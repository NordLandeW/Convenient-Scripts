// Offline integration test: node qr-code-scanner/tests/browser.cjs
// Requires playwright (Chromium), jsqr@1.4.0 and qrcode. No installed userscript or browser profile.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');
const QRCode = require('qrcode');

(async () => {
    const payload = 'loaded-only-once';
    const png = await QRCode.toBuffer(payload, { scale: 8 });
    const transparent = await QRCode.toBuffer('transparent', { color: { light: '#00000000' } });
    const inverted = await QRCode.toBuffer('inverted', { color: { dark: '#fff', light: '#00000000' } });
    const browser = await chromium.launch({ headless: true });
    try {
        const page = await browser.newPage();
        page.setDefaultTimeout(5000);
        const loads = [];
        await page.route('**/*', route => {
            const { origin, pathname } = new URL(route.request().url());
            if (pathname === '/') return route.fulfill({
                contentType: 'text/html',
                body: `<!doctype html><img id="photo" width="90" height="75" src="/once.png">`
            });
            loads.push(origin + pathname);
            if (pathname === '/once.png' && loads.length > 1) return route.fulfill({ status: 403 });
            if (pathname === '/blank.svg') return route.fulfill({
                contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"/>'
            });
            return route.fulfill({
                contentType: 'image/png',
                body: pathname === '/cors.png' ? transparent : png,
                headers: pathname === '/cors.png' ? { 'Access-Control-Allow-Origin': '*' } : {}
            });
        });
        await page.goto('https://page.test/');
        const cdp = await page.context().newCDPSession(page);
        const { frameTree } = await cdp.send('Page.getFrameTree');
        const { executionContextId } = await cdp.send('Page.createIsolatedWorld', {
            frameId: frameTree.frame.id, worldName: 'scanner-test'
        });
        async function run(expression) {
            const response = await cdp.send('Runtime.evaluate', {
                expression, contextId: executionContextId, awaitPromise: true, returnByValue: true
            });
            if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
            return response.result.value;
        }
        await run(readFileSync(require.resolve('jsqr'), 'utf8'));
        await run(`
            const requests = [];
            const fixture = Uint8Array.from(atob('${png.toString('base64')}'), c => c.charCodeAt(0));
            const settings = { qr_provider: 'local' };
            function GM_getValue(key, fallback) { return settings[key] ?? fallback; }
            function GM_registerMenuCommand() {}
            function GM_addStyle(css) { document.head.appendChild(document.createElement('style')).textContent = css; }
            async function GM_xmlhttpRequest({ url, onload }) {
                requests.push(url);
                if (url === 'https://page.test/once.png') {
                    const r = await fetch(url);
                    onload({ status: r.status, response: await r.blob() });
                } else if (url === 'https://cdn.test/fallback.png') {
                    onload({ status: 200, response: new Blob([fixture], { type: 'image/png' }) });
                } else if (url.startsWith('https://api.qrserver.com/')) {
                    onload({ status: 200, responseText: '[{"symbol":[{"data":"online"}]}]' });
                } else {
                    onload({ status: 403 });
                }
            }
        `);
        await run(readFileSync(join(__dirname, '..', 'qr-code-scanner.js'), 'utf8'));
        const photo = page.locator('#photo');
        const result = page.locator('.qr-modal-window.active .qr-modal-content');
        async function scan() {
            await photo.evaluate(img => img.decode());
            await photo.hover();
            await page.locator('.qr-scan-btn.visible').click();
            return result.textContent();
        }
        async function nextImage(src, cors = false) {
            await page.locator('#qr-cls-btn').click();
            await photo.evaluate((img, { src, cors }) => {
                if (cors) img.crossOrigin = 'anonymous';
                else img.removeAttribute('crossorigin');
                img.src = src;
            }, { src, cors });
        }

        assert.equal(await scan(), payload);
        assert.deepEqual(loads, ['https://page.test/once.png']);
        assert.deepEqual(await run('requests'), []);
        console.log('PASS displayed image succeeds without a second GET (would return 403)');

        await nextImage('https://cdn.test/cors.png', true);
        assert.equal(await scan(), 'transparent');
        assert.deepEqual(await run('requests'), []);
        console.log('PASS readable cross-origin image with transparent background');

        await page.locator('#qr-cls-btn').click();
        await run(`(async () => {
            const img = document.querySelector('#photo');
            img.src = URL.createObjectURL(new Blob([fixture], { type: 'image/png' }));
            await img.decode();
            URL.revokeObjectURL(img.src);
        })()`);
        assert.equal(await scan(), payload);
        assert.deepEqual(await run('requests'), []);
        console.log('PASS revoked object URL still displayed');

        await nextImage('/blank.svg');
        assert.match(await scan(), /未发现二维码/);
        assert.deepEqual(await run('requests'), []);
        console.log('PASS readable image without a code is not a download error');

        await nextImage('https://cdn.test/fallback.png');
        assert.equal(await scan(), payload);
        assert.deepEqual(await run('requests.splice(0)'), ['https://cdn.test/fallback.png']);
        console.log('PASS unreadable cross-origin pixels fall back to the original image URL');

        await nextImage('https://cdn.test/denied.png');
        assert.match(await scan(), /403/);
        const requests = await run('requests.splice(0)');
        assert.ok(requests.length && requests.every(url => url === 'https://cdn.test/denied.png'));
        console.log('PASS cross-origin denial keeps the HTTP error and never calls an online decoder');

        // The host page can disallow loading blob: URLs, even for a local screenshot.
        await page.evaluate(() => {
            const policy = document.createElement('meta');
            policy.httpEquiv = 'Content-Security-Policy';
            policy.content = "img-src 'self' data: https://cdn.test";
            document.head.appendChild(policy);
        });
        // Build the paste event in the page, without reading or writing the system clipboard.
        await run(`settings.qr_provider = 'qrserver'`);
        const target = page.locator('.qr-paste');
        await target.click();
        await target.evaluate((el, base64) => {
            if (document.activeElement !== el) throw new Error('Paste area did not take focus');
            const data = new DataTransfer();
            const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
            data.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
            document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true }));
        }, transparent.toString('base64'));
        assert.equal(await result.textContent(), 'transparent');
        assert.deepEqual(await run('requests'), []);
        console.log('PASS manual paste stays local even if the saved provider changed');

        await nextImage('https://page.test/public.png');
        assert.equal(await scan(), 'online');
        const [api] = await run('requests');
        assert.equal(new URL(api).searchParams.get('fileurl'), 'https://page.test/public.png');
        console.log('PASS explicit online provider still receives the selected URL');

        await run(`requests.length = 0; settings.qr_provider = 'local'`);
        await nextImage('data:image/png;base64,' + inverted.toString('base64'));
        assert.equal(await scan(), 'inverted');
        assert.deepEqual(await run('requests'), []);
        console.log('PASS light code on transparent background');
    } finally {
        await browser.close();
    }
})().catch(error => { console.error(error); process.exitCode = 1; });
