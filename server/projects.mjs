// 프로젝트(저장소) 설정 로더.
// 설정 파일(office.config.json)이 있으면 그것을 쓰고, 없으면 OFFICE_REPO 하나를 "default" 프로젝트로 취급합니다(기존 방식).
import fs from 'node:fs';
import path from 'node:path';

const ID_RE = /^[a-z0-9][a-z0-9-]{0,19}$/;
const MAX_SETUP = 8;
const MAX_COPY = 20;

const bad = (file, msg) => new Error(`설정 파일 오류 (${file}): ${msg}`);

function checkRelative(file, where, p) {
  if (typeof p !== 'string' || !p.trim() || p.length > 200) throw bad(file, `${where}: 경로가 비어 있거나 너무 깁니다.`);
  const norm = p.replace(/\\/g, '/');
  if (path.isAbsolute(p) || /^[a-zA-Z]:/.test(norm) || norm.startsWith('/')) throw bad(file, `${where}: "${p}" 는 저장소 안의 상대 경로여야 합니다.`);
  const parts = norm.split('/').filter(Boolean);
  if (parts.includes('..')) throw bad(file, `${where}: "${p}" 에 ".." 를 쓸 수 없습니다.`);
  if (parts[0]?.toLowerCase() === '.git') throw bad(file, `${where}: .git 안의 파일은 복사할 수 없습니다.`);
  return parts.join('/');
}

export function loadProjects({ env, root, roles }) {
  const explicit = env.OFFICE_CONFIG ? path.resolve(env.OFFICE_CONFIG) : null;
  const file = explicit ?? path.join(root, 'office.config.json');
  const exists = fs.existsSync(file);
  if (explicit && !exists) throw new Error(`OFFICE_CONFIG 파일을 찾을 수 없습니다: ${explicit}`);

  if (!exists) {
    const repo = env.OFFICE_REPO ? path.resolve(env.OFFICE_REPO) : null;
    return {
      source: repo ? 'OFFICE_REPO' : null,
      projects: repo ? [{ id: 'default', name: path.basename(repo) || '기본 저장소', repo, setup: [], copy: [], promptHeader: '' }] : [],
      templates: [],
    };
  }

  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch (e) { throw bad(file, `JSON 을 읽을 수 없습니다: ${e.message}`); }
  if (!Array.isArray(raw.projects) || !raw.projects.length) throw bad(file, '"projects" 배열이 필요합니다.');
  if (raw.projects.length > 10) throw bad(file, '프로젝트는 최대 10개입니다.');

  const base = path.dirname(file);
  const seen = new Set();
  const projects = raw.projects.map((p, i) => {
    const where = `projects[${i}]`;
    if (!p || typeof p !== 'object') throw bad(file, `${where}: 객체여야 합니다.`);
    if (typeof p.id !== 'string' || !ID_RE.test(p.id)) throw bad(file, `${where}.id: 영문 소문자/숫자/하이픈 1~20자여야 합니다.`);
    if (seen.has(p.id)) throw bad(file, `${where}.id: "${p.id}" 가 중복되었습니다.`);
    seen.add(p.id);
    if (typeof p.repo !== 'string' || !p.repo.trim()) throw bad(file, `${where}.repo: 저장소 경로가 필요합니다.`);
    const repo = path.resolve(base, p.repo);
    const setup = p.setup ?? [];
    if (!Array.isArray(setup) || setup.length > MAX_SETUP || setup.some((c) => typeof c !== 'string' || !c.trim() || c.length > 300)) {
      throw bad(file, `${where}.setup: 문자열 명령의 배열(최대 ${MAX_SETUP}개, 각 300자 이하)이어야 합니다.`);
    }
    const copy = p.copy ?? [];
    if (!Array.isArray(copy) || copy.length > MAX_COPY) throw bad(file, `${where}.copy: 경로 배열(최대 ${MAX_COPY}개)이어야 합니다.`);
    const header = p.promptHeader ?? '';
    if (typeof header !== 'string' || header.length > 4000) throw bad(file, `${where}.promptHeader: 4000자 이하의 문자열이어야 합니다.`);
    return {
      id: p.id,
      name: typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 40) : p.id,
      repo,
      setup: setup.map((c) => c.trim()),
      copy: copy.map((c, j) => checkRelative(file, `${where}.copy[${j}]`, c)),
      promptHeader: header.trim(),
    };
  });

  const templates = (raw.templates ?? []).map((t, i) => {
    const where = `templates[${i}]`;
    if (!t || typeof t.name !== 'string' || !t.name.trim() || typeof t.task !== 'string' || !t.task.trim()) throw bad(file, `${where}: name 과 task 가 필요합니다.`);
    if (t.role != null && !roles[t.role]) throw bad(file, `${where}.role: 알 수 없는 역할 "${t.role}" 입니다.`);
    if (t.project != null && !seen.has(t.project)) throw bad(file, `${where}.project: 알 수 없는 프로젝트 "${t.project}" 입니다.`);
    return { name: t.name.trim().slice(0, 40), role: t.role ?? null, project: t.project ?? null, task: t.task.slice(0, 8000) };
  });
  if (templates.length > 30) throw bad(file, '템플릿은 최대 30개입니다.');

  return { source: file, projects, templates };
}
