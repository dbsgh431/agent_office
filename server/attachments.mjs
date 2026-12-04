// 이미지 첨부: 화면 캡처(UI 버그, 에러 화면)를 작업 지시·추가 지시에 붙인다.
// 데이터 폴더(attachments/<작업 id>/)에 저장해 두었다가, 에이전트에게 보낼 때 Claude 메시지의 image 블록으로 넣는다.
// 작업 폴더에는 넣지 않는다 (커밋에 섞이지 않게).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const IMAGE_LIMITS = { count: 4, bytes: 5 * 1024 * 1024 };
const TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const httpError = (status, message) => Object.assign(new Error(message), { status });

/** 요청 본문의 images([{ type, data(base64), name }])를 검사해 저장하고, 저장한 목록을 돌려준다 */
export function saveImages(dataDir, agentId, images) {
  if (images == null) return [];
  if (!Array.isArray(images)) throw httpError(400, 'images 는 배열이어야 합니다.');
  if (images.length > IMAGE_LIMITS.count) throw httpError(400, `이미지는 한 번에 ${IMAGE_LIMITS.count}개까지 붙일 수 있습니다.`);
  const dir = path.join(dataDir, 'attachments', agentId);
  const out = [];
  for (const img of images) {
    const ext = TYPES[img?.type];
    if (!ext) throw httpError(400, 'PNG, JPEG, GIF, WebP 이미지만 붙일 수 있습니다.');
    const buf = Buffer.from(String(img.data ?? ''), 'base64');
    if (!buf.length) throw httpError(400, '이미지 내용이 비어 있습니다.');
    if (buf.length > IMAGE_LIMITS.bytes) throw httpError(400, `이미지 하나는 ${IMAGE_LIMITS.bytes / 1024 / 1024}MB 이하여야 합니다.`);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`);
    fs.writeFileSync(file, buf);
    out.push({ file, type: img.type, name: String(img.name ?? '').slice(0, 80) || path.basename(file) });
  }
  return out;
}

/** 저장해 둔 첨부를 Claude 메시지의 image 블록으로 (파일이 사라졌으면 건너뜀) */
export function imageBlocks(list) {
  const out = [];
  for (const a of list ?? []) {
    try { out.push({ type: 'image', source: { type: 'base64', media_type: a.type, data: fs.readFileSync(a.file).toString('base64') } }); } catch { /* 지워진 파일 */ }
  }
  return out;
}

export const parseAttachments = (json) => { try { const v = JSON.parse(json ?? 'null'); return Array.isArray(v) ? v : []; } catch { return []; } };
export const removeAttachments = (dataDir, agentId) => { try { fs.rmSync(path.join(dataDir, 'attachments', agentId), { recursive: true, force: true }); } catch { /* 무시 */ } };
