'use strict';
// Adapter for a separately configured LOCAL staging backend. Never auto-discover
// or start hardware from the isolated development launcher.
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');

// Keep auto as a compatibility alias; every accepted capture scans both sides through the ADF.
const SOURCES = ['auto', 'feeder', 'duplex'];
function scanFailure(error, stdout, stderr, signal) {
  if (signal?.aborted) return Object.assign(new Error('Scan cancelled.'), { code: 'CANCELLED' });
  if (error?.killed || error?.code === 'ETIMEDOUT') return Object.assign(new Error('Scanning timed out. Check the scanner and try a smaller stack.'), { code: 'TIMEOUT' });
  const detail = [stdout, stderr, error?.message].filter(Boolean).join('\n');
  // Empty/unsupported feeder never falls back to the scanner glass.
  // Never retry a jam, interrupted connection, timeout or ambiguous failure.
  let code = 'SCAN_FAILED', message = 'Scanner did not respond. Check its connection and try again.';
  if (/paper jam|paperjam|80210002/i.test(detail)) { code = 'PAPER_JAM'; message = 'Paper jam. Clear the feeder and reload all pages before trying again.'; }
  else if (/cover.*open|80210016/i.test(detail)) { code = 'COVER_OPEN'; message = 'Close the scanner cover and try again.'; }
  else if (/offline|communication.*interrupt|80210005|8021000a/i.test(detail)) { code = 'OFFLINE'; message = 'Scanner connection interrupted. Check the same Wi-Fi/LAN and try again.'; }
  else if (/busy|80210006/i.test(detail)) { code = 'BUSY'; message = 'Scanner is busy. Close Windows Scan and try again.'; }
  else if (/no pages are in the feeder|feeder.*empty|no (?:paper|documents?).*(?:feeder|adf)|80210003/i.test(detail)) { code = 'FEEDER_EMPTY'; message = 'No paper detected in the feeder. Place your document in the top feeder.'; }
  else if (/duplex.*(?:not supported|unsupported)|does not support.*duplex/i.test(detail)) { code = 'DUPLEX_UNSUPPORTED'; message = 'Both-side scanning is unavailable with this scanner driver.'; }
  else if (/does not support using a feeder|(?:feeder|adf).*(?:not supported|unsupported)|(?:not supported|unsupported).*(?:feeder|adf)/i.test(detail)) { code = 'FEEDER_UNSUPPORTED'; message = 'This scanner driver does not expose the feeder. Run CONFIGURE-SCANNER.bat and select the HP WIA, TWAIN or eSCL device that supports it.'; }
  // CLI diagnostics are bounded and shown as text by the UI, never as HTML.
  const diagnostic = [stdout, stderr].filter(Boolean).join(' ').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 500);
  return Object.assign(new Error(message + (diagnostic ? ' Scanner: ' + diagnostic : '')), { code });
}

function createScanner({ executable, driver, device, scratchDir, source = 'duplex', run = execFile } = {}) {
  if (!path.isAbsolute(executable || '') || !['wia', 'twain', 'escl'].includes(driver) || !device || !path.isAbsolute(scratchDir || '')) {
    throw new Error('Configure an absolute NAPS2 console path, WIA/TWAIN/eSCL driver, exact device name and private scratch directory.');
  }
  let busy = false;
  return {
    async capture(signal, requestedSource = source) {
      if (!SOURCES.includes(requestedSource)) throw new Error('Only the document feeder is supported.');
      if (busy) throw new Error('Scanner is busy. Please wait and try again.');
      busy = true;
      let dir;
      try {
        if (signal?.aborted) throw new Error('Scan cancelled.');
        await fs.mkdir(scratchDir, { recursive: true });
        dir = await fs.mkdtemp(path.join(scratchDir, 'scan-'));
        for (const input of ['duplex']) {
          if (signal?.aborted) throw new Error('Scan cancelled.');
          const output = path.join(dir, input + '.pdf');
          const result = await new Promise(resolve => run(executable, [
            '--noprofile', '--driver', driver, '--device', device,
            '--source', input, '--pagesize', 'a4', '--dpi', '200',
            '--bitdepth', 'color', '--disableocr', '-o', output
          ], { windowsHide: true, shell: false, timeout: 120000, maxBuffer: 65536, signal },
          (error, stdout, stderr) => resolve({ error, stdout, stderr })));
          if (signal?.aborted) throw new Error('Scan cancelled.');
          const stat = await fs.stat(output).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
          if (result.error || !stat?.size) {
            const failure = scanFailure(result.error, result.stdout, result.stderr, signal);
            if (stat?.size) { failure.code = 'INCOMPLETE_SCAN'; failure.message += ' The scan may be incomplete; reload the entire document. No partial document was accepted.'; }
            throw failure;
          }
          if (stat.size > 20 * 1024 * 1024) throw new Error('Scanned document is too large. Use a smaller stack.');
          const bytes = await fs.readFile(output);
          if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('Scanner returned an invalid PDF.');
          return bytes;
        }
      } finally {
        try {
          // Only our freshly allocated child directory is ever removed.
          if (dir && path.dirname(dir) === path.resolve(scratchDir)) await fs.rm(dir, { recursive: true, force: true });
        } finally { busy = false; }
      }
    }
  };
}

function scannerHandler({ scanner = null, origin = '' } = {}) {
  return async (req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
    if (!scanner) return reply(503, { error: 'Scanner is not configured on this kiosk. Please contact the operator.' });
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) || req.headers.origin !== origin || req.headers['x-kiosk-scanner'] !== 'capture') {
      return reply(403, { error: 'Scan requests must come from this kiosk.' });
    }
    if (req.method !== 'POST') return reply(405, { error: 'Method not allowed.' });
    const source = req.headers['x-kiosk-scan-source'];
    if (source !== undefined && !SOURCES.includes(source)) return reply(400, { error: 'Invalid scan source.' });
    const abort = new AbortController();
    const cancel = () => { if (!res.writableEnded) abort.abort(); };
    res.on('close', cancel);
    try {
      const bytes = await scanner.capture(abort.signal, source);
      if (abort.signal.aborted) return;
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(bytes);
    } catch (error) {
      if (!abort.signal.aborted) reply(503, { error: error.message, code: error.code || 'SCAN_FAILED' });
    } finally { res.off('close', cancel); }
  };
}
module.exports = { createScanner, scannerHandler };
