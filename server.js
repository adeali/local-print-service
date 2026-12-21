const express = require('express');
const cors = require('cors');
const puppeteer = require('puppeteer');
const ptp = require('pdf-to-printer');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const app = express();
const PORT = Number(process.env.PORT) || 5001;
const ALLOWED_ORIGINS = new Set([
    'https://rsudpb.com',
    'http://rsudpb.com',
    'https://www.rsudpb.com',
    'http://www.rsudpb.com',
    'https://rsudbalangan.com',
    'http://rsudbalangan.com',
    'https://www.rsudbalangan.com',
    'http://www.rsudbalangan.com',
    'http://localhost',
    'http://localhost:4200',
    'http://127.0.0.1',
    'http://127.0.0.1:4200',
    'https://192.168.18.50',
    'http://192.168.18.50',
    'https://10.10.0.3',
    'http://10.10.0.3'
]);
const ALLOWED_EXACT_HOSTNAMES = new Set([
    'localhost',
    '127.0.0.1',
    '192.168.18.50',
    '10.10.0.3'
]);
const ALLOWED_DOMAINS = [
    'rsudpb.com',
    'rsudbalangan.com'
];
const PRINT_URL_BASE = 'https://rsudpb.com/';
const DEFAULT_CONFIG_DIR = process.platform === 'win32' ? 'C:\\his-printer' : path.join(__dirname, 'config');
const CONFIG_FILE = process.env.PRINTER_CONFIG_FILE || path.join(DEFAULT_CONFIG_DIR, 'setting-printer.txt');
const FALLBACK_CONFIG_FILE = path.join(__dirname, 'setting-printer.txt');
const PRINTER_PURPOSES = ['bukti_pendaftaran', 'etiket', 'kwitansi', 'default'];

function normalizePrintersMap(input) {
    const src = input && typeof input === 'object' ? input : {};
    return {
        bukti_pendaftaran: String(src.bukti_pendaftaran || '').trim(),
        etiket: String(src.etiket || '').trim(),
        kwitansi: String(src.kwitansi || '').trim(),
        default: String(src.default || '').trim()
    };
}

function getEffectivePrinterName(config, purpose = 'bukti_pendaftaran') {
    const printers = normalizePrintersMap(config?.printers);
    if (purpose && printers[purpose]) {
        return printers[purpose];
    }
    return printers.default || printers.bukti_pendaftaran || String(config?.printerName || '').trim() || '';
}

function buildConfigResponse(rawConfig, configPath) {
    const printers = normalizePrintersMap(rawConfig?.printers);
    const autoPrint = rawConfig?.autoPrint !== false;
    return {
        printerName: printers.bukti_pendaftaran || printers.default || '',
        autoPrint,
        printers,
        configPath
    };
}

function parsePrinterConfig(rawText) {
    const printers = normalizePrintersMap({});
    let legacyPrinterName = '';
    let autoPrint = true;

    if (rawText && typeof rawText === 'string') {
        for (const line of rawText.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
                continue;
            }
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx === -1) {
                continue;
            }
            const key = trimmed.slice(0, eqIdx).trim().toUpperCase();
            const val = trimmed.slice(eqIdx + 1).trim();
            if (key === 'PRINTER_BUKTI_PENDAFTARAN') {
                printers.bukti_pendaftaran = val;
            } else if (key === 'PRINTER_ETIKET') {
                printers.etiket = val;
            } else if (key === 'PRINTER_KWITANSI') {
                printers.kwitansi = val;
            } else if (key === 'PRINTER_DEFAULT') {
                printers.default = val;
            } else if (key === 'PRINTER_NAME') {
                legacyPrinterName = val;
            } else if (key === 'AUTO_PRINT') {
                autoPrint = !['false', '0', 'no', 'off'].includes(val.toLowerCase());
            }
        }
    }

    if (!printers.bukti_pendaftaran && !printers.default && legacyPrinterName) {
        printers.bukti_pendaftaran = legacyPrinterName;
    }

    return {
        printerName: printers.bukti_pendaftaran || printers.default || '',
        autoPrint,
        printers
    };
}

function serializePrinterConfig(config) {
    const printers = normalizePrintersMap(config?.printers);
    const lines = [
        '# Pengaturan Printer HIS Local Print Service (dapat diedit langsung dengan Notepad)',
        '# Isi nama printer persis seperti di Windows, atau kosongkan untuk memakai printer default',
        `PRINTER_BUKTI_PENDAFTARAN=${printers.bukti_pendaftaran}`,
        `PRINTER_ETIKET=${printers.etiket}`,
        `PRINTER_KWITANSI=${printers.kwitansi}`,
        `PRINTER_DEFAULT=${printers.default}`,
        `AUTO_PRINT=${config?.autoPrint === false ? 'false' : 'true'}`,
        ''
    ];
    return lines.join('\r\n');
}

function resolveWritableConfigPath() {
    for (const candidate of [CONFIG_FILE, FALLBACK_CONFIG_FILE]) {
        try {
            const dir = path.dirname(candidate);
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }
            if (!fs.existsSync(candidate)) {
                fs.writeFileSync(candidate, serializePrinterConfig({ printers: {}, autoPrint: true }), 'utf8');
            }
            return candidate;
        } catch {
            // Coba lokasi cadangan bila tidak punya izin tulis
        }
    }
    return CONFIG_FILE;
}

function readPrinterConfig() {
    const targetPath = resolveWritableConfigPath();
    try {
        const raw = fs.readFileSync(targetPath, 'utf8');
        return buildConfigResponse(parsePrinterConfig(raw), targetPath);
    } catch {
        return buildConfigResponse({ printers: {}, autoPrint: true }, targetPath);
    }
}

function writePrinterConfig(partial) {
    const current = readPrinterConfig();
    const nextPrinters = normalizePrintersMap(current.printers);

    if (partial?.printers && typeof partial.printers === 'object') {
        for (const key of PRINTER_PURPOSES) {
            if (partial.printers[key] !== undefined) {
                nextPrinters[key] = String(partial.printers[key] || '').trim();
            }
        }
    }

    const requestedPurpose = typeof partial?.purpose === 'string' ? partial.purpose.trim().toLowerCase() : '';
    if (requestedPurpose && PRINTER_PURPOSES.includes(requestedPurpose) && partial?.printerName !== undefined) {
        nextPrinters[requestedPurpose] = String(partial.printerName || '').trim();
    } else if (!partial?.printers && partial?.printerName !== undefined) {
        nextPrinters.bukti_pendaftaran = String(partial.printerName || '').trim();
    }

    const next = {
        printers: nextPrinters,
        autoPrint: partial?.autoPrint !== undefined ? Boolean(partial.autoPrint) : current.autoPrint
    };
    const targetPath = resolveWritableConfigPath();
    fs.writeFileSync(targetPath, serializePrinterConfig(next), 'utf8');
    return buildConfigResponse(next, targetPath);
}

function isOriginAllowed(origin) {
    if (!origin) return true;
    if (ALLOWED_ORIGINS.has(origin)) return true;
    try {
        const parsed = new URL(origin);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
            return false;
        }
        if (ALLOWED_EXACT_HOSTNAMES.has(parsed.hostname)) {
            return true;
        }
        return ALLOWED_DOMAINS.some(
            (domain) => parsed.hostname === domain || parsed.hostname.endsWith(`.${domain}`)
        );
    } catch {
        return false;
    }
}

function getPrintUrlBase(requestOrigin) {
    if (!requestOrigin) return PRINT_URL_BASE;
    try {
        const parsed = new URL(requestOrigin);
        if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
            return PRINT_URL_BASE;
        }
        if (isOriginAllowed(requestOrigin)) {
            return `${parsed.origin}/`;
        }
    } catch {
        return PRINT_URL_BASE;
    }
    return PRINT_URL_BASE;
}

function normalizePrintUrl(value, requestOrigin) {
    if (typeof value !== 'string' || !value.trim()) {
        const error = new Error('URL cetak harus berupa teks URL yang tidak kosong.');
        error.statusCode = 400;
        throw error;
    }

    let parsedUrl;
    try {
        // Relative paths from the HIS page are resolved against the caller origin (or PRINT_URL_BASE fallback).
        parsedUrl = new URL(value.trim(), getPrintUrlBase(requestOrigin));
    } catch {
        const error = new Error('URL cetak tidak valid. Kirim URL penuh atau path relatif, misalnya /laporan/cetak?id=123.');
        error.statusCode = 400;
        throw error;
    }

    if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        const error = new Error('URL cetak harus menggunakan http atau https.');
        error.statusCode = 400;
        throw error;
    }

    return parsedUrl.href;
}

async function getAvailablePrinters() {
    if (process.platform === 'darwin') {
        const { stdout } = await execFileAsync('/usr/bin/lpstat', ['-p']);
        return stdout
            .split(/\r?\n/)
            .map((line) => line.match(/^printer (\S+)\s/))
            .filter(Boolean)
            .map((match) => ({ deviceId: match[1], name: match[1], paperSizes: [] }));
    }

    if (process.platform === 'win32') {
        try {
            const script = [
                '$printers = @(Get-CimInstance Win32_Printer -ErrorAction SilentlyContinue);',
                'if (!$printers) { $printers = @(Get-WmiObject Win32_Printer -ErrorAction SilentlyContinue) };',
                '$result = @($printers | ForEach-Object {',
                '  [PSCustomObject]@{',
                '    deviceId = $_.DeviceID;',
                '    name = $_.Name;',
                '    paperSizes = @($_.PrinterPaperNames)',
                '  }',
                '});',
                'ConvertTo-Json -InputObject $result -Compress'
            ].join(' ');

            const { stdout } = await execFileAsync('powershell.exe', [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                script
            ]);

            if (stdout && stdout.trim()) {
                const parsed = JSON.parse(stdout.trim());
                const list = Array.isArray(parsed) ? parsed : [parsed];
                return list.map((p) => ({
                    deviceId: p.deviceId || p.name || '',
                    name: p.name || p.deviceId || '',
                    paperSizes: Array.isArray(p.paperSizes) ? p.paperSizes : (p.paperSizes ? [p.paperSizes] : [])
                }));
            }
            return [];
        } catch (pwError) {
            console.warn('PowerShell printer query gagal, mencoba fallback ptp:', pwError.message);
        }
    }

    return ptp.getPrinters();
}

function isThermalReceiptPrinter(printerName) {
    if (!printerName) return false;
    return /tm-?t|receipt|thermal|pos-?\d|t82|t88|58mm|80mm/i.test(printerName);
}

const printerHeightCache = new Map();

async function getPrinterPaperHeightMm(printerName) {
    if (!printerName || process.platform !== 'win32') return null;
    if (printerHeightCache.has(printerName)) {
        return printerHeightCache.get(printerName);
    }
    try {
        const escaped = printerName.replace(/'/g, "''");
        const script = `(Get-PrintConfiguration -PrinterName '${escaped}' -ErrorAction Stop).PrintTicketXML`;
        const { stdout } = await execFileAsync('powershell.exe', [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            script
        ]);
        const match = stdout.match(/MediaSizeHeight[\s\S]*?<psf:Value[^>]*>(\d+)<\/psf:Value>/i);
        if (match) {
            const heightMm = Number(match[1]) / 1000;
            if (Number.isFinite(heightMm) && heightMm > 50) {
                printerHeightCache.set(printerName, heightMm);
                return heightMm;
            }
        }
    } catch (err) {
        console.warn(`Gagal membaca tinggi kertas printer "${printerName}":`, err.message);
    }
    return isThermalReceiptPrinter(printerName) ? 297 : null;
}

function findMatchingPdfDictEnd(src, startIndex) {
    let depth = 0;
    let i = startIndex;
    while (i < src.length - 1) {
        const two = src.slice(i, i + 2);
        if (two === '<<') {
            depth++;
            i += 2;
        } else if (two === '>>') {
            depth--;
            i += 2;
            if (depth === 0) return i;
        } else if (src[i] === '(') {
            // Skip PDF literal string
            i++;
            let parenDepth = 1;
            while (i < src.length && parenDepth > 0) {
                if (src[i] === '\\') {
                    i += 2;
                } else {
                    if (src[i] === '(') parenDepth++;
                    else if (src[i] === ')') parenDepth--;
                    i++;
                }
            }
        } else {
            i++;
        }
    }
    return -1;
}

/**
 * Untuk printer struk thermal (mis. EPSON TM-T82 Roll Paper 80 x 297 mm),
 * SumatraPDF memusatkan halaman PDF pendek secara vertikal sehingga muncul ruang
 * kosong besar di atas struk. Fungsi ini memakai PDF incremental update
 * (ISO 32000-1) untuk memperpanjang tinggi kanvas ke tinggi kertas driver dan
 * menempelkan konten asli (vektor utuh) tepat di bagian atas halaman.
 */
function alignSinglePageReceiptPdfToTop(pdfPath, targetHeightMm) {
    if (!targetHeightMm || !Number.isFinite(targetHeightMm)) return false;

    const origBuf = fs.readFileSync(pdfPath);
    const src = origBuf.toString('latin1');

    // Hanya proses PDF 1 halaman dengan tabel xref klasik
    if (!/\/Type\s*\/Pages\b[\s\S]*?\/Count\s+1\b/.test(src)) return false;
    const trailerMatch = src.match(/trailer\s*<<([\s\S]*?)>>\s*startxref\s+(\d+)\s*%%EOF\s*$/);
    if (!trailerMatch) return false;

    const trailerBody = trailerMatch[1];
    const prevXref = Number(trailerMatch[2]);
    const sizeMatch = trailerBody.match(/\/Size\s+(\d+)/);
    const rootMatch = trailerBody.match(/\/Root\s+(\d+\s+\d+\s+R)/);
    const infoMatch = trailerBody.match(/\/Info\s+(\d+\s+\d+\s+R)/);
    if (!sizeMatch || !rootMatch || !Number.isFinite(prevXref)) return false;

    const prevSize = Number(sizeMatch[1]);
    const rootRef = rootMatch[1];
    const infoRef = infoMatch ? infoMatch[1] : null;

    // Cari objek /Type /Page
    const pageObjRegex = /(\d+)\s+(\d+)\s+obj\s*<</g;
    let pageMatch = null;
    let pageDictEnd = -1;
    let m;
    while ((m = pageObjRegex.exec(src)) !== null) {
        const dictStart = m.index + m[0].length - 2;
        const dictEnd = findMatchingPdfDictEnd(src, dictStart);
        if (dictEnd === -1) continue;
        const dictText = src.slice(dictStart, dictEnd);
        if (/\/Type\s*\/Page(?![a-zA-Z])/.test(dictText)) {
            pageMatch = { objNum: Number(m[1]), genNum: Number(m[2]), dictText };
            pageDictEnd = dictEnd;
            break;
        }
    }
    if (!pageMatch || pageDictEnd === -1) return false;

    const mbMatch = pageMatch.dictText.match(/\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/);
    if (!mbMatch) return false;

    const x0 = parseFloat(mbMatch[1]);
    const y0 = parseFloat(mbMatch[2]);
    const x1 = parseFloat(mbMatch[3]);
    const y1 = parseFloat(mbMatch[4]);
    const widthPt = x1 - x0;
    const heightPt = y1 - y0;

    // Sisakan 1 mm margin aman agar tidak memicu halaman ke-2 kosong akibat pembulatan
    const maxReceiptWidthPt = (85 * 72) / 25.4;
    const targetHeightPt = ((targetHeightMm - 1) * 72) / 25.4;
    if (widthPt > maxReceiptWidthPt || heightPt >= targetHeightPt - 14) {
        return false;
    }

    const contentsSingle = pageMatch.dictText.match(/\/Contents\s+(\d+\s+\d+\s+R)/);
    const contentsArray = pageMatch.dictText.match(/\/Contents\s*\[([^\]]+)\]/);
    if (!contentsSingle && !contentsArray) return false;

    const origContents = contentsSingle ? contentsSingle[1] : contentsArray[1].trim();
    const dyPt = targetHeightPt - heightPt;
    const newY1 = y0 + targetHeightPt;
    const newMediaBox = `/MediaBox [${x0} ${y0} ${x1} ${newY1.toFixed(2)}]`;

    const preObjNum = prevSize;
    const postObjNum = prevSize + 1;
    const newSize = prevSize + 2;

    let updatedDict = pageMatch.dictText.replace(
        /\/MediaBox\s*\[[^\]]+\]/,
        newMediaBox
    );
    if (/\/CropBox\s*\[[^\]]+\]/.test(updatedDict)) {
        updatedDict = updatedDict.replace(
            /\/CropBox\s*\[[^\]]+\]/,
            `/CropBox [${x0} ${y0} ${x1} ${newY1.toFixed(2)}]`
        );
    }
    if (contentsSingle) {
        updatedDict = updatedDict.replace(
            /\/Contents\s+\d+\s+\d+\s+R/,
            `/Contents [${preObjNum} 0 R ${origContents} ${postObjNum} 0 R]`
        );
    } else {
        updatedDict = updatedDict.replace(
            /\/Contents\s*\[[^\]]+\]/,
            `/Contents [${preObjNum} 0 R ${origContents} ${postObjNum} 0 R]`
        );
    }

    const preStream = `q\n1 0 0 1 0 ${dyPt.toFixed(3)} cm\n`;
    const postStream = `\nQ\n`;

    const chunks = [];
    let offset = origBuf.length;
    if (origBuf[origBuf.length - 1] !== 0x0a) {
        chunks.push(Buffer.from('\n', 'latin1'));
        offset += 1;
    }

    const appendChunk = (text) => {
        const buf = Buffer.from(text, 'latin1');
        const start = offset;
        chunks.push(buf);
        offset += buf.length;
        return start;
    };

    const pageOffset = appendChunk(
        `${pageMatch.objNum} ${pageMatch.genNum} obj\n${updatedDict}\nendobj\n`
    );
    const preOffset = appendChunk(
        `${preObjNum} 0 obj\n<</Length ${Buffer.byteLength(preStream, 'latin1')}>>\nstream\n${preStream}endstream\nendobj\n`
    );
    const postOffset = appendChunk(
        `${postObjNum} 0 obj\n<</Length ${Buffer.byteLength(postStream, 'latin1')}>>\nstream\n${postStream}endstream\nendobj\n`
    );

    const xrefEntry = (off) => `${String(off).padStart(10, '0')} 00000 n \n`;
    const newXrefOffset = offset;
    const xrefParts = [
        `xref\n`,
        `${pageMatch.objNum} 1\n`,
        xrefEntry(pageOffset),
        `${preObjNum} 2\n`,
        xrefEntry(preOffset),
        xrefEntry(postOffset),
        `trailer\n<< /Size ${newSize} /Root ${rootRef}${infoRef ? ` /Info ${infoRef}` : ''} /Prev ${prevXref} >>\n`,
        `startxref\n${newXrefOffset}\n%%EOF\n`
    ];
    appendChunk(xrefParts.join(''));

    fs.writeFileSync(pdfPath, Buffer.concat([origBuf, ...chunks]));
    console.log(
        `[ThermalTopAlign] Struk ${((widthPt * 25.4) / 72).toFixed(1)}x${((heightPt * 25.4) / 72).toFixed(1)}mm ` +
        `ditempel rata atas pada kanvas ${((targetHeightPt * 25.4) / 72).toFixed(1)}mm (geser atas +${((dyPt * 25.4) / 72).toFixed(1)}mm)`
    );
    return true;
}

const VALID_PRINT_SCALES = new Set(['noscale', 'shrink', 'fit']);

async function printPdf(pdfPath, printerName, orientation, scale) {
    if (process.platform === 'darwin') {
        const args = [];
        if (printerName) args.push('-d', printerName);
        if (orientation) args.push('-o', `orientation-requested=${orientation === 'landscape' ? 4 : 3}`);
        args.push(pdfPath);
        return execFileAsync('/usr/bin/lp', args);
    }

    const options = {};
    if (printerName) options.printer = printerName;
    if (orientation) options.orientation = orientation;
    if (scale && VALID_PRINT_SCALES.has(String(scale).toLowerCase())) {
        options.scale = String(scale).toLowerCase();
    }
    return ptp.print(pdfPath, options);
}

function findInstalledBrowser() {
    if (process.platform === 'win32') {
        const programFiles = process.env['ProgramFiles'] || 'C:\\Program Files';
        const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
        const localAppData = process.env['LOCALAPPDATA'] || '';

        const candidates = [
            // Google Chrome
            path.join(programFiles, 'Google\\Chrome\\Application\\chrome.exe'),
            path.join(programFilesX86, 'Google\\Chrome\\Application\\chrome.exe'),
            path.join(localAppData, 'Google\\Chrome\\Application\\chrome.exe'),
            // Microsoft Edge (bawaan Windows 10 & 11)
            path.join(programFilesX86, 'Microsoft\\Edge\\Application\\msedge.exe'),
            path.join(programFiles, 'Microsoft\\Edge\\Application\\msedge.exe'),
            path.join(localAppData, 'Microsoft\\Edge\\Application\\msedge.exe'),
        ];

        for (const candidate of candidates) {
            if (candidate && fs.existsSync(candidate)) {
                return candidate;
            }
        }
    } else if (process.platform === 'darwin') {
        const macCandidates = [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Chromium.app/Contents/MacOS/Chromium'
        ];
        for (const candidate of macCandidates) {
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }
    } else if (process.platform === 'linux') {
        const linuxCandidates = [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium-browser',
            '/usr/bin/chromium'
        ];
        for (const candidate of linuxCandidates) {
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }
    }
    return null;
}

function getBrowserLaunchOptions() {
    const options = {
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    };
    const configuredPath = process.env.PUPPETEER_EXECUTABLE_PATH;

    if (configuredPath) {
        if (!fs.existsSync(configuredPath)) {
            throw new Error(`Browser tidak ditemukan di ${configuredPath}. Pastikan PUPPETEER_EXECUTABLE_PATH sudah benar.`);
        }
        options.executablePath = configuredPath;
        return options;
    }

    // 1. Cek Chromium bawaan Puppeteer
    try {
        const defaultPath = puppeteer.executablePath();
        if (defaultPath && fs.existsSync(defaultPath)) {
            options.executablePath = defaultPath;
            return options;
        }
    } catch {
        // Lanjut ke browser yang terpasang di sistem
    }

    // 2. Fallback otomatis: Gunakan Google Chrome atau Microsoft Edge yang terinstall di OS
    const installedPath = findInstalledBrowser();
    if (installedPath) {
        console.log(`Chromium bawaan Puppeteer tidak ditemukan. Menggunakan browser sistem: ${installedPath}`);
        options.executablePath = installedPath;
        return options;
    }

    throw new Error(
        'Tidak ditemukan Google Chrome, Microsoft Edge, atau Chromium di komputer ini. ' +
        'Silakan install Google Chrome atau set path browser di environment variable PUPPETEER_EXECUTABLE_PATH.'
    );
}

// Log requests without recording document HTML, URLs, or other print payloads.
app.use((req, res, next) => {
    const startedAt = Date.now();
    res.on('finish', () => {
        const origin = req.get('origin') || 'local/CLI';
        const errorDetail = res.locals.errorMessage ? ` error=${JSON.stringify(res.locals.errorMessage)}` : '';
        console.log(`[${new Date().toISOString()}] ${req.method} ${req.path} origin=${origin} status=${res.statusCode} ${Date.now() - startedAt}ms${errorDetail}`);
    });
    next();
});

// Allow same-machine CLI requests, and browser requests from allowed origins.
app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && !isOriginAllowed(origin)) {
        return res.status(403).json({ success: false, message: 'Origin tidak diizinkan.' });
    }
    next();
});
app.use(cors({
    origin: (origin, callback) => {
        if (!origin || isOriginAllowed(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Origin tidak diizinkan.'));
        }
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type']
}));
app.use(express.json());

app.get('/health', (req, res) => {
    res.json({ success: true, service: 'local-print-service' });
});

app.get('/config', (req, res) => {
    try {
        const config = readPrinterConfig();
        res.json({ success: true, config });
    } catch (error) {
        res.locals.errorMessage = error.message;
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/config', (req, res) => {
    try {
        const { printerName, purpose, printers, autoPrint } = req.body || {};
        const config = writePrinterConfig({ printerName, purpose, printers, autoPrint });
        console.log(`Pengaturan printer disimpan ke ${config.configPath}: ${JSON.stringify(config.printers)} AUTO_PRINT=${config.autoPrint}`);
        res.json({ success: true, config });
    } catch (error) {
        res.locals.errorMessage = error.message;
        res.status(500).json({ success: false, message: error.message });
    }
});

// Get list of printers
app.get('/printers', async (req, res) => {
    try {
        const printers = await getAvailablePrinters();
        const config = readPrinterConfig();
        res.json({ success: true, printers, config });
    } catch (error) {
        res.locals.errorMessage = error.message;
        console.error('Get printers Error:', error.stack || error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Print URL or HTML
app.post('/print', async (req, res) => {
    const { url, html, printerName, orientation, purpose, scale } = req.body;
    const requestedPurpose = typeof purpose === 'string' && purpose.trim()
        ? purpose.trim().toLowerCase()
        : 'bukti_pendaftaran';
    const effectivePrinterName = (typeof printerName === 'string' && printerName.trim())
        ? printerName.trim()
        : getEffectivePrinterName(readPrinterConfig(), requestedPurpose);

    if (!url && !html) {
        return res.status(400).json({ success: false, message: 'Harap sediakan url atau html untuk dicetak.' });
    }

    let browser = null;
    let tempPdfPath = null;
    let isPrintedOrSaved = false;

    try {
        console.log(`Menyiapkan dokumen untuk printer: ${effectivePrinterName || 'Default Printer'}${orientation ? ' (orientasi: ' + orientation + ')' : ''}`);
        const targetUrl = url ? normalizePrintUrl(url, req.get('origin')) : null;

        browser = await puppeteer.launch(getBrowserLaunchOptions());
        console.log(`Browser siap: ${await browser.version()}`);
        const page = await browser.newPage();

        // 1. Tangani popup/dialog agar tidak membekukan proses headless browser
        page.on('dialog', async (dialog) => {
            console.log(`[Puppeteer] Dialog "${dialog.message()}" (${dialog.type()}) ditolak otomatis.`);
            await dialog.dismiss().catch(() => {});
        });

        // 2. Nonaktifkan window.print() dan window.close() di halaman agar tidak
        //    memicu status "Page is already being printed" saat page.pdf() dipanggil.
        await page.evaluateOnNewDocument(() => {
            window.print = () => {
                console.log('[Puppeteer] window.print() dipanggil oleh halaman dan diabaikan.');
            };
            window.close = () => {
                console.log('[Puppeteer] window.close() dipanggil oleh halaman dan diabaikan.');
            };
        });

        if (targetUrl) {
            // Jika dikirimkan URL (misal URL Laporan)
            console.log(`Membuka halaman untuk dicetak: ${new URL(targetUrl).origin}`);
            await page.goto(targetUrl, { waitUntil: 'networkidle0' });
        } else {
            // Jika dikirimkan raw HTML, sisipkan juga script pencegah window.print() inline
            let contentToSet = html;
            const disablePrintScript = '<script>window.print=function(){};window.close=function(){};</script>';
            if (/<head[^>]*>/i.test(contentToSet)) {
                contentToSet = contentToSet.replace(/<head[^>]*>/i, `$&${disablePrintScript}`);
            } else {
                contentToSet = disablePrintScript + contentToSet;
            }
            await page.setContent(contentToSet, { waitUntil: 'networkidle0' });
        }

        // Tunggu hingga font selesai dimuat jika didukung
        try {
            await page.evaluateHandle('document.fonts.ready');
        } catch {}

        // Generate PDF sementara (utamakan ukuran CSS @page jika didefinisikan pada dokumen cetak)
        const uniqueSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        tempPdfPath = path.join(__dirname, `temp_print_${uniqueSuffix}.pdf`);
        const pdfOptions = {
            path: tempPdfPath,
            format: 'A4',
            preferCSSPageSize: true,
            printBackground: true
        };
        if (orientation) {
            pdfOptions.landscape = orientation === 'landscape';
        }
        await page.pdf(pdfOptions);

        // Selalu tutup browser segera setelah PDF selesai dibuat
        await browser.close();
        browser = null;

        // Deteksi orientasi otomatis dari PDF jika tidak ditentukan
        let effectiveOrientation = orientation;
        if (!effectiveOrientation) {
            try {
                const pdfContent = fs.readFileSync(tempPdfPath, 'latin1');
                const mb = pdfContent.match(/\/MediaBox\s*\[\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\]/);
                if (mb) {
                    const width = parseFloat(mb[3]) - parseFloat(mb[1]);
                    const height = parseFloat(mb[4]) - parseFloat(mb[2]);
                    effectiveOrientation = width > height ? 'landscape' : 'portrait';
                    console.log(`Deteksi otomatis orientasi dokumen: ${effectiveOrientation} (${width.toFixed(1)} x ${height.toFixed(1)} pt)`);
                }
            } catch (err) {
                console.warn('Gagal mendeteksi orientasi PDF:', err.message);
            }
        }

        // Deteksi apakah printer yang dipilih adalah virtual PDF printer (misal: Microsoft Print to PDF)
        if (effectivePrinterName && effectivePrinterName.toLowerCase().includes('print to pdf')) {
            const desktopDir = path.join(process.env.USERPROFILE || process.env.HOME || '', 'Desktop');
            const testFileName = `Hasil_Cetak_ODD_${Date.now()}.pdf`;
            const destPath = path.join(desktopDir, testFileName);
            fs.copyFileSync(tempPdfPath, destPath);
            console.log(`[Uji Coba] Dokumen berhasil disimpan ke Desktop: ${destPath}`);
            isPrintedOrSaved = true;
            setTimeout(() => {
                if (fs.existsSync(tempPdfPath)) {
                    fs.unlinkSync(tempPdfPath);
                }
            }, 3000);
            return res.json({ success: true, message: `Berhasil disimpan ke Desktop (${testFileName}) untuk pengujian.` });
        }

        // Untuk printer struk thermal (mis. EPSON TM-T82), cegah SumatraPDF memusatkan
        // PDF pendek secara vertikal di tengah kertas 80 x 297 mm, dan gunakan mode 'shrink'
        // agar SumatraPDF menghormati area cetak kiri (OriginWidth) tanpa memotong huruf
        // pertama (karena lebar PDF 72mm <= area cetak 72.07mm, skala tetap 100% utuh).
        let effectiveScale = scale;
        if (isThermalReceiptPrinter(effectivePrinterName)) {
            try {
                const paperHeightMm = await getPrinterPaperHeightMm(effectivePrinterName);
                alignSinglePageReceiptPdfToTop(tempPdfPath, paperHeightMm);
                if (String(scale || '').toLowerCase() === 'noscale') {
                    effectiveScale = 'shrink';
                    console.log('[ThermalTopAlign] Mode cetak disesuaikan dari noscale -> shrink agar margin kiri tidak terpotong (skala tetap ~100%).');
                }
            } catch (alignErr) {
                console.warn('[ThermalTopAlign] Gagal menyelaraskan PDF ke atas, lanjut cetak normal:', alignErr.message);
            }
        }

        // Kirim ke printer menggunakan CUPS di macOS, atau pdf-to-printer di Windows.
        const printResult = await printPdf(tempPdfPath, effectivePrinterName, effectiveOrientation, effectiveScale);
        if (printResult?.stdout) console.log(`Print queue: ${printResult.stdout.trim()}`);
        isPrintedOrSaved = true;

        // Hapus file sementara setelah diprint
        setTimeout(() => {
            if (fs.existsSync(tempPdfPath)) {
                fs.unlinkSync(tempPdfPath);
            }
        }, 5000);

        res.json({ success: true, message: 'Berhasil dikirim ke printer.' });

    } catch (error) {
        res.locals.errorMessage = error.message;
        console.error('Print Error:', error);

        // Hapus file sementara jika gagal mencetak
        if (!isPrintedOrSaved && tempPdfPath && fs.existsSync(tempPdfPath)) {
            try {
                fs.unlinkSync(tempPdfPath);
            } catch {}
        }

        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    } finally {
        // Pastikan proses browser selalu ditutup jika masih terbuka karena error
        if (browser) {
            try {
                await browser.close();
            } catch (closeErr) {
                console.warn('Gagal menutup browser saat cleanup:', closeErr.message);
            }
        }
    }
});

const server = app.listen(PORT, () => {
    console.log(`Local Print Service berjalan di http://localhost:${PORT}`);
    console.log(`Origin browser yang diizinkan: ${[...ALLOWED_ORIGINS].join(', ')}`);
    console.log(`Cek status: http://localhost:${PORT}/health`);
});

server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} sedang dipakai. Tutup proses yang menggunakannya atau jalankan dengan PORT=PORT_LAIN.`);
        process.exit(1);
    }
    console.error('Gagal menjalankan Local Print Service:', error);
    process.exit(1);
});

// Kompatibilitas: jika berjalan di port 5001, dengarkan juga di 5000 jika belum terpakai
if (PORT === 5001) {
    try {
        const fallbackServer = app.listen(5000, () => {
            console.log('Kompatibilitas: Service juga aktif di http://localhost:5000');
        });
        fallbackServer.on('error', () => {
            // Abaikan jika port 5000 sedang dipakai proses lain
        });
    } catch { }
}
