'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const MAX_OCR_IMAGES = 3;
const DEFAULT_OCR_TIMEOUT_MS = 4500;

function parseImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return null;
  const rawExt = match[1].toLowerCase();
  const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (!buffer || buffer.length === 0) return null;
  return { ext, buffer };
}

function escapePsSingleQuoted(str) {
  return String(str || '').replace(/'/g, "''");
}

function buildWindowsOcrScript(filePaths) {
  const pathList = filePaths.map((p) => `'${escapePsSingleQuoted(p)}'`).join(', ');
  return [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    '$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq \'IAsyncOperation`1\' })[0]',
    'function Await($WinRtTask, $ResultType) {',
    '  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)',
    '  $netTask = $asTask.Invoke($null, @($WinRtTask))',
    '  $netTask.Wait(-1) | Out-Null',
    '  return $netTask.Result',
    '}',
    '$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]',
    '$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]',
    '$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]',
    '$null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType=WindowsRuntime]',
    '$null = [Windows.Media.Ocr.OcrResult, Windows.Media.Ocr, ContentType=WindowsRuntime]',
    '$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
    'if ($null -eq $engine) { exit 2 }',
    `$paths = @(${pathList})`,
    '$outputs = New-Object System.Collections.Generic.List[string]',
    'foreach ($imgPath in $paths) {',
    '  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imgPath)) ([Windows.Storage.StorageFile])',
    '  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
    '  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
    '  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
    '  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])',
    '  $lines = @()',
    '  foreach ($line in $result.Lines) { if ($line.Text) { $lines += $line.Text } }',
    '  $outputs.Add(($lines -join "`n"))',
    '  $stream.Dispose()',
    '}',
    'Write-Output ($outputs -join "`n---`n")'
  ].join('\n');
}

function buildMacVisionJxaScript(filePaths) {
  const jsonPaths = JSON.stringify(filePaths);
  return [
    'ObjC.import("Foundation");',
    'ObjC.import("Vision");',
    `const paths = ${jsonPaths};`,
    'const outputs = [];',
    'for (let i = 0; i < paths.length; i++) {',
    '  const url = $.NSURL.fileURLWithPath(paths[i]);',
    '  const handler = $.VNImageRequestHandler.alloc.initWithURLOptions(url, $());',
    '  const req = $.VNRecognizeTextRequest.alloc.init;',
    '  req.recognitionLevel = $.VNRequestTextRecognitionLevelAccurate;',
    '  req.usesLanguageCorrection = true;',
    '  const ok = handler.performRequestsError($( [req] ), null);',
    '  if (ok) {',
    '    const results = req.results;',
    '    const count = results ? results.count : 0;',
    '    const lines = [];',
    '    for (let j = 0; j < count; j++) {',
    '      const top = results.objectAtIndex(j).topCandidates(1);',
    '      if (top && top.count > 0) {',
    '        lines.push(ObjC.unwrap(top.objectAtIndex(0).string));',
    '      }',
    '    }',
    '    outputs.push(lines.join("\\n"));',
    '  }',
    '}',
    'outputs.join("\\n---\\n");'
  ].join('\n');
}

function runExecFile(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        return reject(err);
      }
      return resolve(String(stdout || '').trim());
    });
  });
}

async function recognizeImages(dataUrls, { platform = process.platform, timeoutMs = DEFAULT_OCR_TIMEOUT_MS, execImpl = runExecFile } = {}) {
  const startedAt = Date.now();
  if (!Array.isArray(dataUrls) || dataUrls.length === 0) {
    return { ok: false, text: '', platform, latencyMs: 0, error: 'no_images' };
  }
  if (platform !== 'win32' && platform !== 'darwin') {
    return { ok: false, text: '', platform, latencyMs: 0, error: 'unsupported_platform' };
  }

  const parsed = dataUrls.slice(0, MAX_OCR_IMAGES).map(parseImageDataUrl).filter(Boolean);
  if (parsed.length === 0) {
    return { ok: false, text: '', platform, latencyMs: 0, error: 'invalid_images' };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'planck-ocr-'));
  const filePaths = [];
  try {
    parsed.forEach((item, idx) => {
      const filePath = path.join(tmpDir, `snap_${idx}.${item.ext}`);
      fs.writeFileSync(filePath, item.buffer);
      filePaths.push(filePath);
    });

    let text = '';
    if (platform === 'win32') {
      const psScript = buildWindowsOcrScript(filePaths);
      const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
      text = await execImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
        timeoutMs
      );
    } else if (platform === 'darwin') {
      const jxaScript = buildMacVisionJxaScript(filePaths);
      text = await execImpl('osascript', ['-l', 'JavaScript', '-e', jxaScript], timeoutMs);
    }

    const cleaned = String(text || '').trim();
    return {
      ok: cleaned.length > 0,
      text: cleaned,
      platform,
      latencyMs: Date.now() - startedAt
    };
  } catch (err) {
    return {
      ok: false,
      text: '',
      platform,
      latencyMs: Date.now() - startedAt,
      error: err?.message || 'native_ocr_failed'
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_e) {}
  }
}

module.exports = {
  parseImageDataUrl,
  buildWindowsOcrScript,
  buildMacVisionJxaScript,
  recognizeImages
};
