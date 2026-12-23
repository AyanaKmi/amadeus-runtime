// Single source for file eligibility, extension format routing and MIME lookup
// tables. Domain permission allowlists stay domain-specific (they are separate
// export names), but their contents and shared mapping tables have one source.
// Pure declarations only: no I/O, no runtime imports.

export const TEXT_FILE_EXTENSIONS = Object.freeze([
  '.txt', '.md', '.markdown', '.json', '.csv', '.log', '.js', '.mjs', '.cjs',
  '.ts', '.jsx', '.tsx', '.vue', '.css', '.html', '.py', '.java', '.yaml', '.yml'
]);
export const MARKDOWN_EXTENSIONS = Object.freeze(['.md', '.markdown']);
export function textFormatOfExtension(extension) {
  return MARKDOWN_EXTENSIONS.includes(String(extension ?? '').toLowerCase()) ? 'markdown' : 'txt';
}

export const DOCUMENT_FORMATS = Object.freeze(['pdf', 'docx', 'xlsx', 'pptx']);
export const FILE_DOCUMENT_EXTENSION_FORMATS = Object.freeze({
  '.pdf': 'pdf',
  '.docx': 'docx',
  '.xlsx': 'xlsx',
  '.pptx': 'pptx'
});

export const TEMP_RAG_FORMATS = Object.freeze(['pdf', 'docx', 'xlsx', 'pptx', 'txt', 'md']);
export const TEMP_RAG_FORMAT_ALIASES = Object.freeze({
  pdf: 'pdf', docx: 'docx', xlsx: 'xlsx', pptx: 'pptx',
  txt: 'txt', text: 'txt', md: 'md', markdown: 'md'
});
export const TEMP_RAG_EXTENSION_FORMATS = Object.freeze({
  '.pdf': 'pdf', '.docx': 'docx', '.xlsx': 'xlsx', '.pptx': 'pptx',
  '.txt': 'txt', '.md': 'md', '.markdown': 'md'
});

export const DSH_FALLBACK_EXTENSIONS = Object.freeze([
  '.txt', '.md', '.json', '.py', '.js', '.ts', '.tsx', '.jsx', '.css', '.html',
  '.sql', '.csv', '.yaml', '.yml', '.xml', '.sh', '.ps1'
]);

export const AVTOOL_OWNER_FILE_EXTENSIONS = Object.freeze([
  '.txt', '.json', '.zip', '.jpg', '.png', '.mp4', '.mp3', '.m4a', '.wav'
]);

export const AVTOOL_LOCAL_MEDIA_EXTENSIONS = Object.freeze([
  '.mp4', '.mkv', '.webm', '.flv', '.mov', '.avi', '.ts', '.m4v', '.wmv',
  '.mp3', '.m4a', '.aac', '.wav', '.flac', '.ogg', '.opus', '.wma'
]);

export const CORPUS_IMPORT_EXTENSIONS = Object.freeze(['.md', '.txt']);

export const ARTIFACT_MIME_BY_EXTENSION = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.db': 'application/vnd.sqlite3'
});

export const IMAGE_MIME_BY_EXTENSION = Object.freeze({
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg'
});
export const IMAGE_MIME_FALLBACK = 'image/jpeg';
