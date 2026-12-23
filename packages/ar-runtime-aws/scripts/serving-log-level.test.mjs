// Lambda drops a JSON log line whose level is below the function's ApplicationLogLevel before it
// reaches the log group. The request line is written by the code behind `lambda.handler`, so every
// function with that handler has to admit the level the line is written at.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { URL } from 'node:url';

const TEMPLATES = ['saml-idp-workload', 'replication-serving', 'saml-browser-workload'];
const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

async function lineLevel() {
  const source = await read('../src/logging/application-log-level.ts');
  const found = /export const SERVING_LAMBDA_LOG_LEVEL\s*=\s*'([A-Z]+)'/u.exec(source);
  assert.ok(found, 'SERVING_LAMBDA_LOG_LEVEL is not exported as a string');
  return found[1];
}

/** The ApplicationLogLevel of each function in a template, by its handler, in template order. */
function functionLogLevels(template) {
  const levels = [];
  let handler;
  for (const line of template.split('\n')) {
    const named = /^\s+Handler:\s*(\S+)\s*$/u.exec(line);
    if (named) {
      assert.equal(handler, undefined, `a function before ${named[1]} sets no ApplicationLogLevel`);
      handler = named[1];
      continue;
    }
    const level = /^\s+ApplicationLogLevel:\s*(\S+)\s*$/u.exec(line);
    if (!level) continue;
    assert.ok(handler, 'an ApplicationLogLevel without a function handler before it');
    levels.push({ handler, level: level[1] });
    handler = undefined;
  }
  assert.equal(handler, undefined, 'the last function sets no ApplicationLogLevel');
  return levels;
}

test('the request line is written through the level constant', async () => {
  const source = await read('../src/logging/request-log.ts');
  assert.match(source, /level: SERVING_LAMBDA_LOG_LEVEL,/u);
  assert.doesNotMatch(source, /level: '(?:INFO|WARN|DEBUG|ERROR)'/u);
});

for (const name of TEMPLATES) {
  test(`${name}: every function behind lambda.handler admits the request line`, async () => {
    const expected = await lineLevel();
    const levels = functionLogLevels(await read(`../deploy/${name}.yaml`));
    const serving = levels.filter(({ handler }) => handler === 'lambda.handler');
    assert.ok(serving.length > 0, 'no function with lambda.handler');
    for (const { level } of serving) assert.equal(level, expected);
  });
}

test('no other template runs lambda.handler', async () => {
  const { readdir } = await import('node:fs/promises');
  const files = (await readdir(new URL('../deploy/', import.meta.url))).filter((file) =>
    file.endsWith('.yaml')
  );
  for (const file of files) {
    if (TEMPLATES.includes(file.replace(/\.yaml$/u, ''))) continue;
    assert.doesNotMatch(
      await read(`../deploy/${file}`),
      /^\s+Handler:\s*lambda\.handler\s*$/mu,
      file
    );
  }
});
