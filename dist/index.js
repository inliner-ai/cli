#!/usr/bin/env node
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const promises_1 = require("node:fs/promises");
const node_path_1 = require("node:path");
const VERSION = '0.1.11';
const IMG_BASE = process.env.INLINER_IMG_URL || 'https://img.inliner.ai';
const API_BASE = process.env.INLINER_API_URL || 'https://api.inliner.ai';
function parseArgs(argv) {
    const args = argv.slice(2);
    const flags = {};
    const positional = [];
    let command = '';
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--') {
            positional.push(...args.slice(i + 1));
            break;
        }
        if (arg.startsWith('--')) {
            const eq = arg.indexOf('=');
            if (eq !== -1) {
                flags[arg.slice(2, eq)] = arg.slice(eq + 1);
            }
            else {
                const next = args[i + 1];
                if (next && !next.startsWith('-')) {
                    flags[arg.slice(2)] = next;
                    i++;
                }
                else {
                    flags[arg.slice(2)] = true;
                }
            }
        }
        else if (arg.startsWith('-') && arg.length === 2) {
            const next = args[i + 1];
            if (next && !next.startsWith('-')) {
                flags[arg[1]] = next;
                i++;
            }
            else {
                flags[arg[1]] = true;
            }
        }
        else if (!command) {
            command = arg;
        }
        else {
            positional.push(arg);
        }
    }
    return { command, positional, flags };
}
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function flag(flags, ...keys) {
    for (const k of keys) {
        if (flags[k] !== undefined)
            return flags[k];
    }
    return undefined;
}
function flagStr(flags, ...keys) {
    const v = flag(flags, ...keys);
    return typeof v === 'string' ? v : undefined;
}
function flagBool(flags, ...keys) {
    return flag(flags, ...keys) === true;
}
function parseCsv(input) {
    if (!input)
        return [];
    return input
        .split(',')
        .map(v => v.trim())
        .filter(Boolean);
}
function getApiKey(flags) {
    const k = flagStr(flags, 'api-key');
    if (k)
        return k;
    if (process.env.INLINER_API_KEY)
        return process.env.INLINER_API_KEY;
    process.stderr.write('Error: No API key. Set INLINER_API_KEY or pass --api-key=KEY\n');
    process.exit(1);
}
function getApiBase(flags) {
    return flagStr(flags, 'api-url') || API_BASE;
}
async function apiFetch(path, apiKey, apiBase, opts) {
    const url = `${apiBase}${path}`;
    return fetch(url, {
        ...opts,
        headers: {
            Authorization: `Bearer ${apiKey}`,
            ...(opts?.headers || {}),
        },
    });
}
async function apiJson(path, apiKey, apiBase, opts) {
    const res = await apiFetch(path, apiKey, apiBase, {
        ...opts,
        headers: {
            'Content-Type': 'application/json',
            ...(opts?.headers || {}),
        },
    });
    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`API ${res.status}: ${body}`);
    }
    return res.json();
}
function parseDataUrlToBuffer(dataUrl) {
    if (!dataUrl || typeof dataUrl !== 'string')
        return null;
    if (!dataUrl.startsWith('data:'))
        return null;
    const parts = dataUrl.split(',', 2);
    if (parts.length !== 2 || !parts[1])
        return null;
    return Buffer.from(parts[1], 'base64');
}
function smartUrlEnabled(flags) {
    // Default ON, disable with --no-smart-url
    return !flagBool(flags, 'no-smart-url');
}
async function recommendUrlSlug(prompt, project, format, apiKey, apiBase, width, height) {
    try {
        return await apiJson('/url/recommend', apiKey, apiBase, {
            method: 'POST',
            body: JSON.stringify({
                prompt,
                project,
                width,
                height,
                extension: format,
            }),
        });
    }
    catch {
        return null;
    }
}
async function generateWithSmartSlug(prompt, project, format, apiKey, apiBase, width, height) {
    const recommendation = await recommendUrlSlug(prompt, project, format, apiKey, apiBase, width, height);
    const fallbackSlug = sanitize(prompt);
    const recommendedSlug = recommendation?.recommendedSlug || fallbackSlug;
    const generationResult = await apiJson('/content/generate', apiKey, apiBase, {
        method: 'POST',
        body: JSON.stringify({
            prompt,
            project,
            slug: recommendedSlug,
            width,
            height,
            extension: format,
        }),
    });
    const contentPath = typeof generationResult?.prompt === 'string' && generationResult.prompt.length > 0
        ? generationResult.prompt.replace(/^\//, '')
        : `${project}/${recommendedSlug}.${format}`;
    const url = `${IMG_BASE}/${contentPath}`;
    const dataFromResponse = parseDataUrlToBuffer(generationResult?.mediaAsset?.data);
    if (dataFromResponse) {
        return { data: dataFromResponse, url, contentPath };
    }
    const fetched = await fetch(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!fetched.ok) {
        const polled = await pollImage(contentPath, apiKey, apiBase, 'Generating');
        return {
            data: polled.data,
            url: polled.url,
            contentPath,
        };
    }
    return {
        data: Buffer.from(await fetched.arrayBuffer()),
        url,
        contentPath,
    };
}
function sanitize(text) {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 100);
}
function parseDimensions(flags) {
    const size = flagStr(flags, 'size');
    if (size) {
        const m = size.match(/^(\d+)x(\d+)$/);
        if (m)
            return { width: +m[1], height: +m[2] };
        process.stderr.write('Error: --size must be WxH (e.g. 1200x600)\n');
        process.exit(1);
    }
    const width = flagStr(flags, 'width', 'w');
    const height = flagStr(flags, 'height');
    if (width || height) {
        return {
            width: width ? parseInt(width, 10) : undefined,
            height: height ? parseInt(height, 10) : undefined,
        };
    }
    // No dimensions specified - let API decide (defaults to 1024x1024)
    return null;
}
async function readStdin() {
    const chunks = [];
    for await (const chunk of process.stdin) {
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}
function mimeForExt(ext) {
    switch (ext.toLowerCase()) {
        case 'jpg':
        case 'jpeg': return 'image/jpeg';
        case 'webp': return 'image/webp';
        case 'gif': return 'image/gif';
        default: return 'image/png';
    }
}
// ---------------------------------------------------------------------------
// Smart output: TTY → URL, piped → binary, --output → file
// ---------------------------------------------------------------------------
async function outputImage(data, url, flags) {
    const out = flagStr(flags, 'output', 'o');
    if (out) {
        await (0, promises_1.writeFile)(out, data);
        process.stderr.write(`Saved to ${out}\n`);
        process.stderr.write(`${url}\n`);
    }
    else if (process.stdout.isTTY) {
        process.stdout.write(url + '\n');
    }
    else {
        process.stdout.write(data);
    }
}
// ---------------------------------------------------------------------------
// Poll helper — fetches content/request-json, waits for 200
// ---------------------------------------------------------------------------
async function pollImage(contentPath, apiKey, apiBase, label, maxSeconds = 180) {
    const jsonPath = `/content/request-json/${contentPath}`;
    const imgUrl = `${IMG_BASE}/${contentPath}`;
    const maxAttempts = Math.ceil(maxSeconds / 3);
    for (let i = 0; i < maxAttempts; i++) {
        const res = await apiFetch(jsonPath, apiKey, apiBase);
        if (res.status === 200) {
            const json = await res.json();
            if (json.mediaAsset?.data) {
                if (process.stderr.isTTY && i > 0)
                    process.stderr.write('\n');
                const [header, base64] = json.mediaAsset.data.split(',');
                return {
                    data: Buffer.from(base64 || header, 'base64'),
                    url: imgUrl,
                };
            }
            // Fallback: fetch from CDN
            const cdn = await fetch(imgUrl);
            if (cdn.ok) {
                if (process.stderr.isTTY && i > 0)
                    process.stderr.write('\n');
                return {
                    data: Buffer.from(await cdn.arrayBuffer()),
                    url: imgUrl,
                };
            }
        }
        if (res.status !== 200 && res.status !== 202) {
            const body = await res.text().catch(() => '');
            throw new Error(`${label} failed (${res.status}): ${body}`);
        }
        // 202 — still processing
        if (process.stderr.isTTY) {
            process.stderr.write(`\r${label}... (${i * 3}s)`);
        }
        await new Promise(r => setTimeout(r, 3000));
    }
    throw new Error(`${label} timed out after ${maxSeconds}s. URL: ${imgUrl}`);
}
// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
async function getProject(flags, apiKey, apiBase) {
    // Check flag first
    const project = flagStr(flags, 'project', 'p');
    if (project)
        return project;
    // Check environment variable
    if (process.env.INLINER_DEFAULT_PROJECT) {
        return process.env.INLINER_DEFAULT_PROJECT;
    }
    // Auto-detect: prioritize default project, then fall back to first project
    try {
        const data = await apiJson('/account/projects', apiKey, apiBase);
        const projects = data.projects || [];
        if (projects.length > 0) {
            // First, try to find the default project
            const defaultProject = projects.find((p) => p.isDefault === 1 || p.isDefault === true);
            if (defaultProject) {
                const projectName = defaultProject.project || defaultProject.namespace;
                if (projectName) {
                    process.stderr.write(`Using default project: ${projectName}\n`);
                    return projectName;
                }
            }
            // Fall back to first project
            const firstProject = projects[0].project || projects[0].namespace;
            if (firstProject) {
                process.stderr.write(`Using project: ${firstProject}\n`);
                return firstProject;
            }
        }
    }
    catch {
        // Fall through to error
    }
    die('Error: --project is required. Set INLINER_DEFAULT_PROJECT or pass --project <ns>');
    return ''; // unreachable, keeps TS happy
}
async function cmdGenerate(pos, flags) {
    const prompt = pos.join(' ');
    if (!prompt)
        die('Usage: inliner-ai generate <prompt> --project <ns> [--size WxH] [--format png|jpg]');
    const apiKey = getApiKey(flags);
    const apiBase = getApiBase(flags);
    const project = await getProject(flags, apiKey, apiBase);
    const dims = parseDimensions(flags);
    const format = flagStr(flags, 'format', 'f') || 'png';
    if (smartUrlEnabled(flags)) {
        const result = await generateWithSmartSlug(prompt, project, format, apiKey, apiBase, dims?.width, dims?.height);
        process.stderr.write(`Generating (smart URL): ${result.url}\n`);
        await outputImage(result.data, result.url, flags);
        return;
    }
    // Legacy behavior
    const slug = sanitize(prompt);
    const contentPath = dims && dims.width && dims.height
        ? `${project}/${slug}_${dims.width}x${dims.height}.${format}`
        : `${project}/${slug}.${format}`;
    process.stderr.write(`Generating (legacy URL): ${IMG_BASE}/${contentPath}\n`);
    const result = await pollImage(contentPath, apiKey, apiBase, 'Generating');
    await outputImage(result.data, result.url, flags);
}
async function cmdEdit(pos, flags) {
    if (pos.length < 2) {
        die('Usage: inliner-ai edit <file|url|-> <instruction> [--project <ns>] [--format png|jpg]');
    }
    const source = pos[0];
    const instruction = pos.slice(1).join(' ');
    const format = flagStr(flags, 'format', 'f') || 'png';
    const apiKey = getApiKey(flags);
    const apiBase = getApiBase(flags);
    const editSlug = sanitize(instruction);
    if (source.startsWith('http://') || source.startsWith('https://')) {
        // URL source — chain edit via content/request path
        let urlPath;
        try {
            urlPath = new URL(source).pathname;
        }
        catch {
            die(`Invalid URL: ${source}`);
            return; // unreachable, keeps TS happy
        }
        // Strip leading slash for content path
        const basePath = urlPath.startsWith('/') ? urlPath.slice(1) : urlPath;
        const contentPath = `${basePath}/${editSlug}.${format}`;
        process.stderr.write(`Editing: ${instruction}\n`);
        const result = await pollImage(contentPath, apiKey, apiBase, 'Editing');
        await outputImage(result.data, result.url, flags);
    }
    else {
        // Local file or stdin
        const project = flagStr(flags, 'project', 'p');
        if (!project)
            die('Error: --project is required when editing local files');
        let imageBuffer;
        let filename;
        if (source === '-') {
            if (process.stdin.isTTY)
                die('Error: No data piped to stdin. Use a file path or pipe data.');
            imageBuffer = await readStdin();
            filename = `upload.${format}`;
        }
        else {
            imageBuffer = await (0, promises_1.readFile)(source);
            filename = (0, node_path_1.basename)(source);
        }
        const ext = (0, node_path_1.extname)(filename).slice(1) || format;
        // Step 1: Upload
        process.stderr.write('Uploading image...\n');
        const uploadName = sanitize(`edit-source-${Date.now()}`);
        const form = new FormData();
        form.append('file', new Blob([imageBuffer], { type: mimeForExt(ext) }), filename);
        form.append('project', project);
        form.append('prompt', uploadName);
        const uploadRes = await apiFetch('/content/upload', apiKey, apiBase, {
            method: 'POST',
            body: form,
        });
        if (!uploadRes.ok) {
            const body = await uploadRes.text().catch(() => '');
            throw new Error(`Upload failed (${uploadRes.status}): ${body}`);
        }
        const uploadData = await uploadRes.json();
        if (!uploadData.success)
            throw new Error(`Upload failed: ${uploadData.message}`);
        const uploadedPath = uploadData.content.prompt; // e.g. "project/edit-source-123.png"
        // Step 2: Edit via URL chaining
        const contentPath = `${uploadedPath}/${editSlug}.${format}`;
        process.stderr.write(`Applying edit: ${instruction}\n`);
        const result = await pollImage(contentPath, apiKey, apiBase, 'Editing');
        await outputImage(result.data, result.url, flags);
    }
}
async function cmdInline(pos, flags) {
    let html;
    if (pos.length > 0 && pos[0] !== '-') {
        html = await (0, promises_1.readFile)(pos[0], 'utf-8');
    }
    else {
        if (process.stdin.isTTY)
            die('Usage: inliner-ai inline <file> [--project <ns>] [--embed]');
        html = (await readStdin()).toString('utf-8');
    }
    const project = flagStr(flags, 'project', 'p');
    const embed = flagBool(flags, 'embed', 'e');
    const apiKey = getApiKey(flags);
    if (embed) {
        // Download img.inliner.ai images and replace with base64 data URIs
        const srcRe = /src=["'](https?:\/\/img\.inliner\.ai\/[^"']+)["']/gi;
        const urls = new Set();
        let m;
        while ((m = srcRe.exec(html)) !== null)
            urls.add(m[1]);
        for (const url of urls) {
            process.stderr.write(`Fetching: ${url}\n`);
            try {
                const res = await fetch(url, {
                    headers: { Authorization: `Bearer ${apiKey}` },
                });
                if (res.ok) {
                    const buf = Buffer.from(await res.arrayBuffer());
                    const ct = res.headers.get('content-type') || 'image/png';
                    const dataUri = `data:${ct};base64,${buf.toString('base64')}`;
                    html = html.replaceAll(url, dataUri);
                }
            }
            catch {
                process.stderr.write(`Warning: Failed to fetch ${url}\n`);
            }
        }
    }
    if (project) {
        // Replace <!-- inliner: description WxH [format] --> comments with img tags
        html = html.replace(/<!--\s*inliner:\s*(.+?)\s+(\d+)x(\d+)\s*(png|jpg)?\s*-->/gi, (_match, desc, w, h, fmt) => {
            const slug = sanitize(desc.trim());
            const f = fmt || 'png';
            const url = `${IMG_BASE}/${project}/${slug}_${w}x${h}.${f}`;
            const alt = desc.trim();
            return `<img src="${url}" alt="${alt}" width="${w}" height="${h}" loading="lazy" />`;
        });
        // Replace <img data-inliner="description" width="W" height="H"> with Inliner src
        html = html.replace(/<img\s([^>]*?)data-inliner=["']([^"']+)["']([^>]*?)>/gi, (_match, before, desc, after) => {
            const attrs = before + after;
            const wm = attrs.match(/width=["']?(\d+)/i);
            const hm = attrs.match(/height=["']?(\d+)/i);
            const w = wm?.[1] || '800';
            const h = hm?.[1] || '600';
            const slug = sanitize(desc);
            const url = `${IMG_BASE}/${project}/${slug}_${w}x${h}.png`;
            const tag = `<img ${before}${after}>`;
            if (/src=["'][^"']*["']/i.test(tag)) {
                return tag.replace(/src=["'][^"']*["']/i, `src="${url}" alt="${desc}"`);
            }
            return `<img src="${url}" alt="${desc}" ${before}${after} loading="lazy">`;
        });
    }
    const out = flagStr(flags, 'output', 'o');
    if (out) {
        await (0, promises_1.writeFile)(out, html);
        process.stderr.write(`Saved to ${out}\n`);
    }
    else {
        process.stdout.write(html);
    }
}
async function cmdProjects(flags) {
    const apiKey = getApiKey(flags);
    const apiBase = getApiBase(flags);
    const data = await apiJson('/account/projects', apiKey, apiBase);
    if (flagBool(flags, 'json')) {
        process.stdout.write(JSON.stringify(data.projects, null, 2) + '\n');
        return;
    }
    const projects = data.projects || [];
    if (!projects.length) {
        console.log('No projects found.');
        return;
    }
    const hdr = 'NAMESPACE'.padEnd(24) + 'NAME'.padEnd(30) + 'IMAGES';
    console.log(hdr);
    console.log('-'.repeat(hdr.length));
    for (const p of projects) {
        const ns = (p.namespace || '').padEnd(24);
        const name = (p.projectName || '').padEnd(30);
        const cnt = String(p.imageCount ?? '-');
        console.log(`${ns}${name}${cnt}`);
    }
}
async function cmdImages(flags) {
    const apiKey = getApiKey(flags);
    const apiBase = getApiBase(flags);
    const params = new URLSearchParams();
    const proj = flagStr(flags, 'project', 'p');
    const search = flagStr(flags, 'search', 's');
    const limit = flagStr(flags, 'limit', 'l');
    const page = flagStr(flags, 'page');
    if (proj)
        params.set('projectId', proj);
    if (search)
        params.set('search', search);
    if (limit)
        params.set('pageSize', limit);
    if (page)
        params.set('page', page);
    const q = params.toString();
    const data = await apiJson(`/content/images${q ? '?' + q : ''}`, apiKey, apiBase);
    if (flagBool(flags, 'json')) {
        process.stdout.write(JSON.stringify(data, null, 2) + '\n');
        return;
    }
    const images = data.items || data.images || [];
    if (!images.length) {
        console.log('No images found.');
        return;
    }
    for (const img of images) {
        const url = img.url || (img.prompt ? `${IMG_BASE}/${String(img.prompt).replace(/^\//, '')}` : img.fileUrl || '');
        const dims = img.width && img.height ? ` (${img.width}x${img.height})` : '';
        const date = img.createdTs ? `  ${new Date(img.createdTs).toLocaleDateString()}` : '';
        console.log(`${url}${dims}${date}`);
    }
    if (data.total)
        console.log(`\n${images.length} of ${data.total} images`);
}
async function cmdUsage(flags) {
    const apiKey = getApiKey(flags);
    const apiBase = getApiBase(flags);
    const data = await apiJson('/account/plan-usage', apiKey, apiBase);
    if (flagBool(flags, 'json')) {
        process.stdout.write(JSON.stringify(data, null, 2) + '\n');
        return;
    }
    console.log('Credit Usage');
    console.log('============');
    const features = data.features || [];
    for (const f of features) {
        const name = (f.description || f.featureCd || 'Unknown').padEnd(32);
        const used = f.used ?? 0;
        const total = f.quantity ?? '\u221e';
        const pct = typeof f.quantity === 'number' && f.quantity > 0
            ? ` (${Math.round((used / f.quantity) * 100)}%)`
            : '';
        console.log(`  ${name}${used} / ${total}${pct}`);
    }
}
async function cmdTags(pos, flags) {
    const action = (pos[0] || 'list').toLowerCase();
    const apiKey = getApiKey(flags);
    const apiBase = getApiBase(flags);
    if (action === 'list' || action === 'ls') {
        const data = await apiJson('/content/tags', apiKey, apiBase);
        const tags = data.tags || data;
        if (flagBool(flags, 'json')) {
            process.stdout.write(JSON.stringify(tags, null, 2) + '\n');
            return;
        }
        if (!Array.isArray(tags) || tags.length === 0) {
            console.log('No tags found.');
            return;
        }
        const hdr = 'TAG'.padEnd(30) + 'COUNT';
        console.log(hdr);
        console.log('-'.repeat(hdr.length));
        for (const row of tags) {
            const tag = String(row.tag || '').padEnd(30);
            const count = String(row.count ?? 0);
            console.log(`${tag}${count}`);
        }
        return;
    }
    const ids = parseCsv(flagStr(flags, 'ids', 'content-ids', 'i'));
    const tags = parseCsv(flagStr(flags, 'tags', 't'));
    if (ids.length === 0) {
        die('Error: --ids is required (comma-separated content IDs).');
    }
    if (tags.length === 0) {
        die('Error: --tags is required (comma-separated tag names).');
    }
    let path = '';
    if (action === 'add') {
        path = '/content/tags';
    }
    else if (action === 'remove' || action === 'rm') {
        path = '/content/tags/remove';
    }
    else if (action === 'replace') {
        path = '/content/tags/replace';
    }
    else {
        die('Usage: inliner-ai tags <list|add|remove|replace> [--ids <id1,id2>] [--tags <tag1,tag2>] [--json]');
    }
    const data = await apiJson(path, apiKey, apiBase, {
        method: 'POST',
        body: JSON.stringify({ contentIds: ids, tags }),
    });
    if (flagBool(flags, 'json')) {
        process.stdout.write(JSON.stringify(data, null, 2) + '\n');
        return;
    }
    console.log(data.message || 'Tags updated successfully.');
}
async function cmdMetadata(pos, flags) {
    const action = (pos[0] || 'update').toLowerCase();
    if (action !== 'update') {
        die('Usage: inliner-ai metadata update --ids <id1,id2> [--title "..."] [--description "..."] [--alt-text "..."] [--caption "..."] [--custom-metadata \'{"k":"v"}\'] [--json]');
    }
    const apiKey = getApiKey(flags);
    const apiBase = getApiBase(flags);
    const ids = parseCsv(flagStr(flags, 'ids', 'content-ids', 'i'));
    if (ids.length === 0) {
        die('Error: --ids is required (comma-separated content IDs).');
    }
    const metadata = {};
    const title = flagStr(flags, 'title');
    const description = flagStr(flags, 'description');
    const altText = flagStr(flags, 'alt-text', 'alt');
    const caption = flagStr(flags, 'caption');
    const customMetadata = flagStr(flags, 'custom-metadata', 'custom');
    if (title !== undefined)
        metadata.title = title;
    if (description !== undefined)
        metadata.description = description;
    if (altText !== undefined)
        metadata.altText = altText;
    if (caption !== undefined)
        metadata.caption = caption;
    if (customMetadata !== undefined) {
        try {
            metadata.customMetadata = JSON.parse(customMetadata);
        }
        catch {
            die('Error: --custom-metadata must be valid JSON.');
        }
    }
    if (Object.keys(metadata).length === 0) {
        die('Error: provide at least one metadata field (--title/--description/--alt-text/--caption/--custom-metadata).');
    }
    const data = await apiJson('/content/metadata', apiKey, apiBase, {
        method: 'POST',
        body: JSON.stringify({ contentIds: ids, metadata }),
    });
    if (flagBool(flags, 'json')) {
        process.stdout.write(JSON.stringify(data, null, 2) + '\n');
        return;
    }
    console.log(data.message || 'Metadata updated successfully.');
}
async function cmdCreateProject(pos, flags) {
    const project = pos[0];
    if (!project) {
        die('Usage: inliner-ai create-project <namespace> --name "Display Name" [--description "Description"] [--default]');
    }
    // Validate project format
    if (!/^[a-z0-9_-]+$/.test(project)) {
        die('Error: Project namespace must contain only lowercase letters, numbers, hyphens, and underscores');
    }
    const displayName = flagStr(flags, 'name', 'display-name');
    if (!displayName) {
        die('Error: --name is required (e.g., --name "My Project")');
    }
    const description = flagStr(flags, 'description', 'desc');
    const isDefault = flagBool(flags, 'default', 'd');
    const apiKey = getApiKey(flags);
    const apiBase = getApiBase(flags);
    const body = {
        project,
        displayName,
    };
    if (description)
        body.description = description;
    if (isDefault)
        body.isDefault = true;
    try {
        const res = await apiFetch('/account/projects', apiKey, apiBase, {
            method: 'POST',
            body: JSON.stringify(body),
            headers: {
                'Content-Type': 'application/json',
            },
        });
        const data = await res.json();
        // Check for API error response (even if HTTP status is 200)
        if (!data.success) {
            die(`Error: ${data.message || 'Failed to create project'}`);
        }
        // Check for HTTP error status
        if (!res.ok) {
            const errorMsg = data.message || `HTTP ${res.status}`;
            die(`Error: ${errorMsg}`);
        }
        if (flagBool(flags, 'json')) {
            process.stdout.write(JSON.stringify(data.project, null, 2) + '\n');
        }
        else {
            console.log(`✓ Project created: ${project}`);
            console.log(`  Display Name: ${displayName}`);
            if (description)
                console.log(`  Description: ${description}`);
            if (isDefault)
                console.log(`  Set as default project`);
            console.log(`\nUse this project with: --project ${project}`);
        }
    }
    catch (err) {
        // Handle network errors or JSON parsing errors
        const errorMsg = err.message || 'Unknown error occurred';
        die(`Error: ${errorMsg}`);
    }
}
// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------
function printHelp(cmd) {
    if (cmd === 'generate' || cmd === 'gen' || cmd === 'g') {
        console.log(`Usage: inliner-ai generate <prompt> [options]

Generate an AI image from a text description.

Options:
  -p, --project <ns>   Project namespace (auto-detects first project if omitted)
  --size <WxH>         Image dimensions (default: API decides, usually 1024x1024)
  --width <n>          Width  (alternative to --size)
  --height <n>         Height (alternative to --size)
  -f, --format <fmt>   png or jpg (default: png)
  --no-smart-url       Disable smart URL recommendation and use legacy slug path
  -o, --output <file>  Save image to file

Output:
  TTY  \u2192 prints the image URL
  Pipe \u2192 outputs raw image bytes
  -o   \u2192 saves to file, prints URL to stderr

Examples:
  inliner-ai generate "modern office hero" -p acme --size 1200x600
  inliner-ai gen "sunset landscape" -p mysite > hero.png
  inliner-ai g "product shot" -p store -o product.png`);
    }
    else if (cmd === 'edit' || cmd === 'e') {
        console.log(`Usage: inliner-ai edit <source> <instruction> [options]

Edit an image using AI. Source can be a local file, an Inliner URL, or "-" for stdin.

Options:
  -p, --project <ns>   Project namespace (required for local files)
  -f, --format <fmt>   Output format: png or jpg (default: png)
  -o, --output <file>  Save result to file

Flow for local files:
  1. Uploads the image to your project
  2. Applies the AI edit via URL chaining
  3. Returns the edited image

Examples:
  inliner-ai edit photo.png "remove the background" -p myproject -o clean.png
  cat photo.jpg | inliner-ai edit - "make it warmer" -p proj > warm.jpg
  inliner-ai edit https://img.inliner.ai/proj/img_800x600.png "add sunset"`);
    }
    else if (cmd === 'inline' || cmd === 'i') {
        console.log(`Usage: inliner-ai inline [file] [options]

Process HTML to resolve Inliner image references. Reads from stdin if no file given.

Options:
  -p, --project <ns>   Default project namespace for placeholders
  -e, --embed          Download images and embed as base64 data URIs
  -o, --output <file>  Save result to file

Supported patterns (with --project):
  <!-- inliner: hero image 1200x600 png -->   \u2192 <img src="..." .../>
  <img data-inliner="product shot" width="800" height="600">

  With --embed:
  Downloads all img.inliner.ai images and replaces with data: URIs.

  Examples:
  inliner-ai inline template.html -p acme > output.html
  cat email.html | inliner-ai inline --embed > email-inlined.html
  inliner-ai inline page.html -p site --embed -o final.html`);
    }
    else if (cmd === 'tags' || cmd === 'tag') {
        console.log(`Usage: inliner-ai tags <list|add|remove|replace> [options]

Manage image tags from the terminal.

Subcommands:
  list                      List account tags with usage counts
  add      --ids --tags     Add tags to one or more assets
  remove   --ids --tags     Remove tags from one or more assets
  replace  --ids --tags     Replace all tags on one or more assets

Options:
  --ids <id1,id2>           Comma-separated content IDs
  --tags <tag1,tag2>        Comma-separated tags
  --json                    Output raw JSON

Examples:
  inliner-ai tags list
  inliner-ai tags add --ids 111,222 --tags hero,banner
  inliner-ai tags remove --ids 111 --tags old-tag
  inliner-ai tags replace --ids 111 --tags product,launch`);
    }
    else if (cmd === 'metadata' || cmd === 'meta') {
        console.log(`Usage: inliner-ai metadata update --ids <id1,id2> [options]

Bulk update metadata on existing assets.

Options:
  --ids <id1,id2>                 Comma-separated content IDs (required)
  --title <text>                  Title override
  --description <text>            Description override
  --alt-text <text>               Alt text override
  --caption <text>                Caption override
  --custom-metadata <json>        JSON metadata object
  --json                          Output raw JSON

Examples:
  inliner-ai metadata update --ids 111,222 --caption "Homepage hero"
  inliner-ai metadata update --ids 111 --alt-text "Team collaborating at whiteboard"
  inliner-ai metadata update --ids 111 --custom-metadata '{"campaign":"spring-2026"}'`);
    }
    else {
        console.log(`inliner-ai \u2014 AI image generation from the terminal

Usage: inliner-ai <command> [options]
       inliner-ai "<description>" [options]  (smart mode)

Commands:
  generate, gen, g    Generate an image from a text prompt
  edit, e             Edit an image with AI instructions
  inline, i           Process HTML with Inliner image references
  projects, proj      List your projects
  create-project      Create a new project (reserves namespace)
  images, img         List generated images
  tags, tag           List/add/remove/replace tags
  metadata, meta      Update metadata on existing assets
  usage, u            Show credit usage

Smart Mode (no command):
  If no command is provided, the first argument is parsed as a smart input:
  • "description_900x600.jpg" → generates 900x600 JPG, saves to file
  • "fat happy cats 900x900" → generates 900x900 PNG, outputs URL
  • "sunset-landscape_1200x600.png" → generates 1200x600 PNG, saves to file
  • "image.jpg" -o custom.png → generates 800x600 JPG, saves to custom.png
  Auto-detects dimensions, format, and output filename from the input string.
  Uses smart URL recommendation by default for concise, readable URLs from long prompts.
  Files with extensions are automatically saved; use -o to override filename.

Global options:
  --api-key <key>     API key (or set INLINER_API_KEY)
  --api-url <url>     API base URL (default: https://api.inliner.ai)
  --no-smart-url      Disable smart URL recommendation and use legacy slug path
  --json              Output raw JSON (projects, images, usage, tags, metadata)
  -h, --help          Show help for a command
  -v, --version       Show version

Examples:
  inliner-ai "hero-image_1200x600.png" -p mysite
  # → Saves to hero-image_1200x600.png automatically
  
  inliner-ai "fat happy cats 900x900" -p mysite
  # → Outputs URL (pipe to file: > cats.png)
  
  inliner-ai "image.jpg" -p mysite -o custom.png
  # → Override output filename
  
  inliner-ai generate "hero image" -p mysite --size 1200x600
  inliner-ai edit photo.png "remove background" -p proj -o clean.png
  cat template.html | inliner-ai inline -p mysite > output.html
  inliner-ai projects
  inliner-ai create-project my-project --name "My Project"
  inliner-ai usage
  inliner-ai tags list
  inliner-ai tags add --ids id1,id2 --tags hero,banner
  inliner-ai metadata update --ids id1,id2 --caption "Homepage hero"

Environment:
  INLINER_API_KEY          API key (from Account > API Keys)
  INLINER_DEFAULT_PROJECT  Default project namespace (if --project omitted)
  INLINER_API_URL          API base URL override
  INLINER_IMG_URL          Image CDN URL override`);
    }
}
function die(msg) {
    process.stderr.write(msg + '\n');
    process.exit(1);
}
function parseSmartInput(input) {
    const result = { description: input };
    // Try to extract dimensions: _WxH, WxH, or "description WxH"
    // Pattern 1: filename_900x600.jpg or filename_900x600.png
    const dimsInFilename = input.match(/_(\d+)x(\d+)\.(jpg|jpeg|png|webp|gif)$/i);
    if (dimsInFilename) {
        result.width = parseInt(dimsInFilename[1], 10);
        result.height = parseInt(dimsInFilename[2], 10);
        result.format = dimsInFilename[3].toLowerCase() === 'jpeg' ? 'jpg' : dimsInFilename[3].toLowerCase();
        result.description = input.replace(/_\d+x\d+\.[^.]+$/i, '').replace(/[._-]+/g, ' ').trim();
        result.outputFile = input;
        return result;
    }
    // Pattern 2: filename_900x600 (no extension)
    const dimsNoExt = input.match(/_(\d+)x(\d+)$/);
    if (dimsNoExt) {
        result.width = parseInt(dimsNoExt[1], 10);
        result.height = parseInt(dimsNoExt[2], 10);
        result.description = input.replace(/_\d+x\d+$/, '').replace(/[._-]+/g, ' ').trim();
        return result;
    }
    // Pattern 3: "description 900x600" or "description 900x600.jpg"
    const dimsInText = input.match(/(.+?)\s+(\d+)x(\d+)(?:\.(jpg|jpeg|png|webp|gif))?$/i);
    if (dimsInText) {
        result.description = dimsInText[1].trim();
        result.width = parseInt(dimsInText[2], 10);
        result.height = parseInt(dimsInText[3], 10);
        if (dimsInText[4]) {
            result.format = dimsInText[4].toLowerCase() === 'jpeg' ? 'jpg' : dimsInText[4].toLowerCase();
        }
        return result;
    }
    // Pattern 4: Extract format from extension if present
    const extMatch = input.match(/\.(jpg|jpeg|png|webp|gif)$/i);
    if (extMatch) {
        result.format = extMatch[1].toLowerCase() === 'jpeg' ? 'jpg' : extMatch[1].toLowerCase();
        result.description = input.replace(/\.[^.]+$/, '').replace(/[._-]+/g, ' ').trim();
        result.outputFile = input;
        return result;
    }
    // No special patterns found, use as-is
    result.description = input.replace(/[._-]+/g, ' ').trim();
    return result;
}
async function cmdSmartGenerate(input, flags) {
    const parsed = parseSmartInput(input);
    // Use parsed dimensions or flags (no defaults - let API decide if not specified)
    const width = parsed.width || (flagStr(flags, 'width', 'w') ? parseInt(flagStr(flags, 'width', 'w'), 10) : undefined);
    const height = parsed.height || (flagStr(flags, 'height') ? parseInt(flagStr(flags, 'height'), 10) : undefined);
    const format = parsed.format || flagStr(flags, 'format', 'f') || 'png';
    // Get project - auto-detect if not specified
    const apiKey = getApiKey(flags);
    const apiBase = getApiBase(flags);
    const project = await getProject(flags, apiKey, apiBase);
    // Set output file if parsed or use flag
    if (parsed.outputFile && !flagStr(flags, 'output', 'o')) {
        flags.output = parsed.outputFile;
    }
    if (smartUrlEnabled(flags)) {
        const result = await generateWithSmartSlug(parsed.description, project, format, apiKey, apiBase, width, height);
        process.stderr.write(`Generating (smart URL): ${result.url}\n`);
        await outputImage(result.data, result.url, flags);
        return;
    }
    // Legacy behavior
    const slug = sanitize(parsed.description);
    const contentPath = width && height
        ? `${project}/${slug}_${width}x${height}.${format}`
        : `${project}/${slug}.${format}`;
    process.stderr.write(`Generating (legacy URL): ${IMG_BASE}/${contentPath}\n`);
    const result = await pollImage(contentPath, apiKey, apiBase, 'Generating');
    await outputImage(result.data, result.url, flags);
}
// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
    const { command, positional, flags } = parseArgs(process.argv);
    if (flagBool(flags, 'version', 'v')) {
        console.log(`inliner-ai ${VERSION}`);
        return;
    }
    if (!command || flagBool(flags, 'help', 'h')) {
        // If no command but positional args exist, try smart generation
        if (!command && positional.length > 0 && !flagBool(flags, 'help', 'h')) {
            try {
                await cmdSmartGenerate(positional.join(' '), flags);
                return;
            }
            catch (err) {
                process.stderr.write(`Error: ${err.message}\n`);
                process.stderr.write(`\nTip: Use 'inliner-ai generate <prompt> --project <ns>' for explicit generation\n`);
                process.exit(1);
            }
        }
        printHelp(command || undefined);
        return;
    }
    try {
        switch (command) {
            case 'generate':
            case 'gen':
            case 'g':
                await cmdGenerate(positional, flags);
                break;
            case 'edit':
            case 'e':
                await cmdEdit(positional, flags);
                break;
            case 'inline':
            case 'i':
                await cmdInline(positional, flags);
                break;
            case 'projects':
            case 'proj':
                await cmdProjects(flags);
                break;
            case 'images':
            case 'img':
                await cmdImages(flags);
                break;
            case 'tags':
            case 'tag':
                await cmdTags(positional, flags);
                break;
            case 'metadata':
            case 'meta':
                await cmdMetadata(positional, flags);
                break;
            case 'usage':
            case 'u':
                await cmdUsage(flags);
                break;
            case 'create-project':
            case 'create':
                await cmdCreateProject(positional, flags);
                break;
            default:
                // If command doesn't start with '-', treat as smart input
                if (command && !command.startsWith('-')) {
                    const smartInput = positional.length > 0
                        ? `${command} ${positional.join(' ')}`
                        : command;
                    await cmdSmartGenerate(smartInput, flags);
                }
                else {
                    process.stderr.write(`Unknown command: ${command}\n`);
                    printHelp();
                    process.exit(1);
                }
        }
    }
    catch (err) {
        process.stderr.write(`Error: ${err.message}\n`);
        process.exit(1);
    }
}
main();
//# sourceMappingURL=index.js.map