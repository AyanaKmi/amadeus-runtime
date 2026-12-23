// Sandboxed model-facing projection for markitdown-mcp in the Phase 03-D lab.
// The real server accepts http/https/file/data URIs; Amadeus must not expose
// arbitrary URIs or local paths to the model. Only allowlisted fileIds mapped
// into a single sandbox root are converted.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const within = (root, target) => {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
};

export function resolveSandboxFile(localPath, allowedRoot) {
  if (typeof localPath !== 'string' || !localPath || localPath.includes('\0')) {
    throw Object.assign(new Error('invalid-path'), { policyCode: 'mcp-invalid-path' });
  }
  if (!path.isAbsolute(localPath)) {
    throw Object.assign(new Error('not-absolute'), { policyCode: 'mcp-invalid-path' });
  }
  if (!path.isAbsolute(String(allowedRoot || ''))) {
    throw Object.assign(new Error('invalid-root'), { policyCode: 'mcp-path-outside-root' });
  }
  const realRoot = fs.realpathSync.native(allowedRoot);
  let realTarget;
  try {
    realTarget = fs.realpathSync.native(localPath);
  } catch {
    throw Object.assign(new Error('not-found'), { policyCode: 'mcp-file-not-found' });
  }
  if (!within(realRoot, realTarget)) {
    throw Object.assign(new Error('outside-root'), { policyCode: 'mcp-path-outside-root' });
  }
  let stat;
  try {
    stat = fs.lstatSync(realTarget);
  } catch {
    throw Object.assign(new Error('not-found'), { policyCode: 'mcp-file-not-found' });
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw Object.assign(new Error('not-regular-file'), { policyCode: 'mcp-file-not-allowed' });
  }
  return realTarget;
}

export function checkMarkitdownUri(uri, allowedRoot) {
  if (typeof uri !== 'string' || uri.length > 2048 || /[\u0000-\u001f\u007f]/.test(uri)) {
    return { ok: false, code: 'mcp-invalid-uri' };
  }
  let url;
  try { url = new URL(uri); } catch { return { ok: false, code: 'mcp-invalid-uri' }; }
  if (url.protocol !== 'file:') return { ok: false, code: 'mcp-uri-scheme-denied', scheme: url.protocol };
  if (url.hostname && url.hostname.toLowerCase() !== 'localhost') {
    return { ok: false, code: 'mcp-uri-scheme-denied', scheme: 'file-remote-host' };
  }
  if (url.username || url.password || url.port) return { ok: false, code: 'mcp-invalid-uri' };
  let localPath;
  try { localPath = fileURLToPath(url); } catch { return { ok: false, code: 'mcp-invalid-uri' }; }
  try {
    const resolved = resolveSandboxFile(localPath, allowedRoot);
    return { ok: true, path: resolved, uri: pathToFileURL(resolved).href };
  } catch (error) {
    return { ok: false, code: error.policyCode || 'mcp-file-not-allowed' };
  }
}

export function uriFromSandboxFile(localPath, allowedRoot) {
  const resolved = resolveSandboxFile(localPath, allowedRoot);
  return pathToFileURL(resolved).href;
}

export function callMarkitdownLocal(adapter, localPath, allowedRoot, options = {}) {
  let uri;
  try {
    uri = uriFromSandboxFile(localPath, allowedRoot);
  } catch (error) {
    return Promise.resolve({ ok: false, isError: true, code: error.policyCode || 'mcp-file-not-allowed', ms: 0 });
  }
  return adapter.call('convert_to_markdown', { uri }, options);
}

export function createSandboxedMarkitdownTool(adapter, { allowedRoot, fileCatalog, maxResultChars = 8000 }) {
  const fileIds = Object.keys(fileCatalog || {});
  return Object.freeze({
    id: 'mcp__markitdown__convert_to_markdown',
    tier: 'optional',
    category: 'system',
    skillId: null,
    name: '转换沙箱文档为 Markdown',
    description: '将已授权的本地沙箱文档转换为 Markdown。只接受白名单 fileId，不接受 URL、路径或原始 URI。',
    parameters: {
      type: 'object',
      properties: {
        fileId: { type: 'string', enum: fileIds }
      },
      required: ['fileId'],
      additionalProperties: false
    },
    execute: async (args, options = {}) => {
      if (!args || typeof args !== 'object' || Array.isArray(args)
        || Object.keys(args).some(key => key !== 'fileId')
        || typeof args.fileId !== 'string') {
        return { ok: false, isError: true, code: 'mcp-invalid-arguments', ms: 0 };
      }
      if (!Object.hasOwn(fileCatalog, args.fileId)) {
        return { ok: false, isError: true, code: 'mcp-file-not-allowed', ms: 0 };
      }
      let target;
      try {
        target = resolveSandboxFile(path.resolve(allowedRoot, fileCatalog[args.fileId]), allowedRoot);
      } catch (error) {
        return { ok: false, isError: true, code: error.policyCode || 'mcp-file-not-allowed', ms: 0 };
      }
      return adapter.call(
        'convert_to_markdown',
        { uri: pathToFileURL(target).href },
        { ...options, maxResultChars }
      );
    }
  });
}
