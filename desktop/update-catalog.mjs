import { writeFile } from 'node:fs/promises';

async function load(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}
const data = await load('https://models.dev/api.json');
const license = await load('https://api.github.com/repos/anomalyco/models.dev/license');
if (license.license?.spdx_id !== 'MIT') throw new Error('Review catalog license');
const catalog = Object.create(null);
for (const provider of ['openai', 'anthropic', 'deepseek', 'google', 'xai', 'mistral', 'alibaba', 'moonshotai', 'zai']) {
  for (const { id, limit, modalities, tool_call } of Object.values(data[provider]?.models || {})) {
    if (!/^[\w.+:/-]{1,100}$/.test(id) || !Number.isSafeInteger(limit?.context) || limit.context <= 0) continue;
    catalog[id] ??= { provider, context: limit.context, output: Number.isSafeInteger(limit.output) && limit.output > 0 ? limit.output : null,
      image: modalities?.input?.includes('image') === true, tools: tool_call === true };
  }
}
if (!catalog['gpt-4o'] || Object.keys(catalog).length < 50) throw new Error('Incomplete catalog');
await writeFile(new URL('../assets/models.dev-LICENSE.txt', import.meta.url), Buffer.from(license.content, 'base64'));
await writeFile(new URL('../assets/model-reference.json', import.meta.url), JSON.stringify(catalog, null, 2));
console.log(Object.keys(catalog).length, 'models');
