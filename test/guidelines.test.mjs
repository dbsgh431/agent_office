// 지침 게시판: 저장·범위·길이 제한·설정 파일 promptHeader 옮기기·변경분 계산
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGuidelines, renderGuidelines, guidelineChanges, LIMITS } from '../server/guidelines.mjs';

const roles = { developer: {}, reviewer: {} };
const projects = [{ id: 'a', name: 'A', promptHeader: 'A 프로젝트 규칙' }, { id: 'b', name: 'B', promptHeader: '' }];
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'office-gl-'));

test('설정 파일의 promptHeader 는 프로젝트 범위 글로 한 번만 옮겨지고, 설정이 바뀌면 따라 바뀐다', () => {
  const dir = tmpDir();
  let g = createGuidelines({ dataDir: dir, projects, roles });
  assert.equal(g.list().length, 1);
  assert.deepEqual(g.list()[0].scope, { projects: ['a'], roles: [] });
  assert.equal(g.list()[0].fromConfig, 'a');
  g = createGuidelines({ dataDir: dir, projects, roles }); // 다시 읽어도 중복되지 않는다
  assert.equal(g.list().length, 1);
  g.update(g.list()[0].id, { body: '게시판에서 고친 내용' });
  g = createGuidelines({ dataDir: dir, projects, roles }); // 설정이 그대로면 게시판의 수정이 유지된다
  assert.equal(g.list()[0].body, '게시판에서 고친 내용');
  g = createGuidelines({ dataDir: dir, projects: [{ ...projects[0], promptHeader: '설정에서 바꾼 규칙' }], roles });
  assert.equal(g.list().length, 1);
  assert.equal(g.list()[0].body, '설정에서 바꾼 규칙');
  g.remove(g.list()[0].id);
  g = createGuidelines({ dataDir: dir, projects: [{ ...projects[0], promptHeader: '설정에서 바꾼 규칙' }], roles });
  assert.equal(g.list().length, 0, '지운 글은 설정이 그대로면 되살아나지 않는다');
});

test('범위: 비워 두면 모든 작업, 프로젝트·역할을 고르면 둘 다 맞는 작업에만', () => {
  const g = createGuidelines({ dataDir: tmpDir(), projects, roles });
  const all = g.add({ title: '공통', body: '모두' });
  g.add({ title: '리뷰어만', body: 'r', scope: { roles: ['reviewer'] } });
  g.add({ title: 'B 개발자', body: 'bd', scope: { projects: ['b'], roles: ['developer'] } });
  g.add({ title: '꺼짐', body: 'x', enabled: false });
  const titles = (p, r) => g.applicable({ project: p, role: r }).map((x) => x.title);
  assert.deepEqual(titles('a', 'developer'), ['A 프로젝트 지침', '공통']);
  assert.deepEqual(titles('b', 'developer'), ['공통', 'B 개발자']);
  assert.deepEqual(titles('b', 'reviewer'), ['공통', '리뷰어만']);
  g.move(all.id, -1);
  assert.deepEqual(titles('a', 'developer'), ['공통', 'A 프로젝트 지침']);
  const text = renderGuidelines(g.applicable({ project: 'a', role: 'developer' }), 'A');
  assert.match(text, /## 공통 지침\n### 공통\n모두/);
  assert.match(text, /## 프로젝트 지침 \(A\)\n### A 프로젝트 지침\nA 프로젝트 규칙/);
  assert.equal(renderGuidelines([], 'A'), '');
});

test('잘못된 입력과 길이 제한', () => {
  const g = createGuidelines({ dataDir: tmpDir(), projects, roles });
  assert.throws(() => g.add({ title: '', body: 'x' }), /제목/);
  assert.throws(() => g.add({ title: 't', body: ' ' }), /내용/);
  assert.throws(() => g.add({ title: 't', body: 'x', scope: { projects: ['nope'] } }), /알 수 없는 프로젝트/);
  assert.throws(() => g.add({ title: 't', body: 'x', scope: { roles: ['ghost'] } }), /알 수 없는 역할/);
  assert.throws(() => g.add({ title: 't', body: 'x'.repeat(LIMITS.body + 1) }), /4000자/);
  for (let i = 0; i < 2; i++) g.add({ title: `긴 글 ${i}`, body: 'y'.repeat(LIMITS.body) });
  assert.throws(() => g.add({ title: '넘침', body: 'z'.repeat(LIMITS.body) }), /너무 깁니다/);
  const off = g.add({ title: '꺼 두면 괜찮음', body: 'z'.repeat(LIMITS.body), enabled: false });
  assert.throws(() => g.update(off.id, { enabled: true }), /너무 깁니다/);
  assert.throws(() => g.update('gl-none', { title: 'x' }), /없는 지침/);
});

test('이어서 지시할 때 전달할 변경분', () => {
  const a = { id: '1', title: '커밋', body: '한국어로' }, b = { id: '2', title: '보고', body: '표로' };
  assert.equal(guidelineChanges([a, b], [a, b]), '');
  const t = guidelineChanges([a, b], [{ ...a, body: '영어로' }, { id: '3', title: '새 규칙', body: 'n' }]);
  assert.match(t, /### 바뀜: 커밋\n영어로/);
  assert.match(t, /### 새로 추가: 새 규칙/);
  assert.match(t, /### 없어짐: 보고/);
  assert.doesNotMatch(t, /한국어로/);
});
