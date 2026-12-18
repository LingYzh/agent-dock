import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, realpath, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

// Drive letters are case-insensitive even for case-sensitive NTFS folders.
export function normalizeDrive(file) {
    return file.replace(/^[a-z]:/, drive => drive.toUpperCase());
}

// Prefer in-process compilation on PowerShell 7. Windows PowerShell's
// external Add-Type compiler can stall on isolated Windows Server hosts.
function handleInspector() {
    const programs = process.env.ProgramW6432 || process.env.ProgramFiles;
    if (programs && path.isAbsolute(programs)) {
        const pwsh = path.join(programs, 'PowerShell/7/pwsh.exe');
        if (existsSync(pwsh)) return pwsh;
    }
    return path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
}

// The Windows child inherits a duplicate of the already-open file as stdin.
// Resolving a pathname again would race a parent directory or junction swap.
export async function openedPath(input, temp, signal) {
    const executable = handleInspector();
    // Add-Type writes compiler files below TEMP. Resolve the private scratch
    // directory independently of the file handle being inspected.
    const scratch = await realpath(temp);
    const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::Error.WriteLine('compiler')
Add-Type -Namespace Dock -Name FilePath -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll")]
public static extern System.IntPtr GetStdHandle(int kind);
[System.Runtime.InteropServices.DllImport("kernel32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
public static extern uint GetFinalPathNameByHandle(System.IntPtr file, System.Text.StringBuilder path, uint capacity, uint flags);
'@
[Console]::Error.WriteLine('handle')
$path = New-Object System.Text.StringBuilder 32768
$length = [Dock.FilePath]::GetFinalPathNameByHandle([Dock.FilePath]::GetStdHandle(-10), $path, $path.Capacity, 0)
if (!$length -or $length -ge $path.Capacity) { throw 'Cannot resolve file handle' }
[Console]::Write($path.ToString())
`;
    signal?.throwIfAborted();
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64')], {
        stdio: [input.fd, 'pipe', 'pipe'], env: { ...process.env, TMP: scratch, TEMP: scratch },
        windowsHide: true, signal, timeout: 10000
    });
    let result = '';
    let stage = '启动';
    // Report only fixed stage names. PowerShell diagnostics can contain user paths.
    child.stderr.setEncoding('utf8').on('data', chunk => {
        if (chunk.includes('handle')) stage = '读取句柄';
        else if (chunk.includes('compiler')) stage = '编译';
    });
    child.stdout.setEncoding('utf8').on('data', chunk => { result += chunk; });
    const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
    });
    signal?.throwIfAborted();
    if (code !== 0 || !result.startsWith('\\\\?\\')) {
        const reason = child.killed ? '超时' : code === 0 ? '输出无效' : '退出码 ' + code;
        throw new Error('无法验证工作目录附件的实际路径（' + path.basename(executable) + '，' + stage + '，' + reason + '）');
    }
    return result.startsWith('\\\\?\\UNC\\') ? '\\\\' + result.slice(8) : result.slice(4);
}

// Only fixed scripts run. User filenames are data, never interpolated into PowerShell.
function windows(script, env, signal, input) {
    const executable = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const code = "$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[System.Text.Encoding]::UTF8\n" + script;
    return new Promise((resolve, reject) => {
        const child = execFile(executable, ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand',
            Buffer.from(code, 'utf16le').toString('base64')], {
            env: { ...process.env, ...env }, signal, windowsHide: true, timeout: input ? 20000 : 110000, maxBuffer: 4 * 1024 * 1024
        }, (error, output) => {
            if (error) reject(new Error(input ? '无法预览此 PDF，可另存为后查看' : '另存为窗口已超时或无法打开'));
            else resolve(output.trim());
        });
        child.stdin.on('error', () => {});
        child.stdin.end(input);
    });
}

let selecting = false;
export async function saveAttachment(source, meta, signal) {
    if (selecting) throw new Error('请先关闭已有的另存为窗口');
    selecting = true;
    try {
        const destination = await windows(String.raw`
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.SaveFileDialog
$dialog.Title = 'Agent Dock · 另存为'
$dialog.InitialDirectory = if (Test-Path -LiteralPath 'E:\') { 'E:\' } else { $env:DOCK_FOLDER }
$dialog.FileName = $env:DOCK_FILENAME
$dialog.AddExtension = $false
$dialog.OverwritePrompt = $false
$dialog.RestoreDirectory = $true
$dialog.AutoUpgradeEnabled = $false
try {
    if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        [Console]::Write($dialog.FileName)
    }
} finally { $dialog.Dispose() }
`, { DOCK_FOLDER: path.dirname(source), DOCK_FILENAME: meta.name }, signal);
        if (!destination) return { cancelled: true };
        await copyVerified(source, meta, destination, signal);
        return { path: destination };
    } finally { selecting = false; }
}

// Use exclusive creation and remove the incomplete file on failure.
export async function copyVerified(source, meta, destination, signal) {
    signal?.throwIfAborted();
    if (!/^[a-z]:\\/i.test(destination) || destination.slice(2).includes(':')) throw new Error('请选择本机文件路径');
    const input = await open(source, 'r');
    try {
        const output = await open(destination, 'wx').catch(error => {
            throw new Error(error.code === 'EEXIST' ? '文件已存在，请另选文件名' : '无法创建文件，请检查目标文件夹');
        });
        let success = false;
        try {
            const hash = createHash('sha256');
            let size = 0;
            for await (const bytes of input.createReadStream({ signal, autoClose: false })) {
                size += bytes.length;
                if (size > meta.size) throw new Error('历史附件大小已变化');
                hash.update(bytes);
                await output.writeFile(bytes);
            }
            signal?.throwIfAborted();
            if (size !== meta.size || hash.digest('hex') !== meta.sha256) throw new Error('历史附件校验失败');
            await output.close();
            success = true;
        } finally {
            if (!success) {
                await output.close();
                await unlink(destination);
            }
        }
    } finally { await input.close(); }
}

// Render a single verified page to pixels. No PDF scripts, URLs or embedded
// files are opened by the webview, even in hosts without a PDF viewer.
export async function pdfPage(bytes, page, signal) {
    if (!Number.isInteger(page) || page < 1 || page > 100000) throw new Error('PDF 页码无效');
    const result = await windows(String.raw`
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Data.Pdf.PdfDocument,Windows.Data.Pdf,ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfPageRenderOptions,Windows.Data.Pdf,ContentType=WindowsRuntime]
$memory = New-Object IO.MemoryStream
[Console]::OpenStandardInput().CopyTo($memory)
$memory.Position = 0
$stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
$op = [Windows.Data.Pdf.PdfDocument]::LoadFromStreamAsync($stream)
$method = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetGenericArguments().Count -eq 1
} | Select-Object -First 1
$doc = $method.MakeGenericMethod([Windows.Data.Pdf.PdfDocument]).Invoke($null,@($op)).GetAwaiter().GetResult()
$pdfPage = $doc.GetPage([uint32]([int]$env:DOCK_PAGE - 1))
try {
    $out = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
    $options = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
    $scale = 1080 / [Math]::Max($pdfPage.Size.Width, $pdfPage.Size.Height)
    $options.DestinationWidth = [Math]::Max(1,[int]($scale * $pdfPage.Size.Width))
    $options.DestinationHeight = [Math]::Max(1,[int]($scale * $pdfPage.Size.Height))
    $action = $pdfPage.RenderToStreamAsync($out, $options)
    $wait = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and !$_.IsGenericMethod -and $_.GetParameters().Count -eq 1
    } | Select-Object -First 1
    $wait.Invoke($null,@($action)).GetAwaiter().GetResult() | Out-Null
    $out.Seek(0)
    $buffer = New-Object IO.MemoryStream
    [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($out).CopyTo($buffer)
    [Console]::Write("$($doc.PageCount) " + [Convert]::ToBase64String($buffer.ToArray()))
} finally { $pdfPage.Dispose() }
`, { DOCK_PAGE: String(page) }, signal, bytes);
    const [pages, data] = result.split(' ');
    if (!data?.startsWith('iVBOR') || !(Number(pages) >= page)) throw new Error('PDF 页面渲染失败');
    return { pages: Number(pages), page, data };
}
