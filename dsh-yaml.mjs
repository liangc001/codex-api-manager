import YAML from 'yaml';
import { patchRows, composeDshLayers } from './dsh-layers.mjs';

const LLM = '@deepseek-ai/dsh-llm-deepseek-api-key';
const AGENT = '@deepseek-ai/dsh-agent-default-model';
export function parseYaml(text) {
  if (text === null || text === undefined || text === '') return null;
  const doc = YAML.parseDocument(text);
  // Parser diagnostics contain source lines, which can include a credential.
  if (doc.errors.length) throw new Error('DSH YAML 配置格式错误，请在 DSH 中检查配置。');
  return doc;
}
export const toPlain = value => YAML.isNode(value) ? value.toJSON() : value;
export function findPatchEntry(doc, id) {
  return doc?.contents?.items?.find(item => YAML.isMap(item) && item.get('id') === id);
}
export function getPatchConfig(doc, id) { return findPatchEntry(doc, id)?.get('config'); }

function select(entries, name, fallbackId) {
  // Explicit names win. A conflicting plugin is never treated as a built-in.
  const choices = entries.filter(row => row.name === name || (!row.name && row.id === fallbackId));
  if (choices.length !== 1 || choices[0].disabled === true || choices[0].parentDisabled || choices[0].enabled === false
    || choices[0].disabled !== undefined && typeof choices[0].disabled !== 'boolean') throw new Error('无法唯一确定启用的 DSH 连接，请先在 DSH 的模型页面配置 API。');
  return choices[0];
}
export function readDshConnection({ baseLayers = [], homeRows = [], patchDoc, credentialsDoc }) {
  const entries = composeDshLayers([...baseLayers, patchRows(patchDoc), homeRows]);
  if (!entries.length) return { baseURL: '', model: '', key: '', models: [], provider: '', entries };
  const llm = select(entries, LLM, 'llm-deepseek');
  const agent = select(entries, AGENT, 'agent-default-model');
  const provider = agent.config.provider;
  if (provider !== 'deepseek-official') throw new Error('当前 DSH 默认模型使用其他适配器，暂不支持切换；请先在 DSH 中选择 DeepSeek API 连接。');
  if (llm.config.protocol !== undefined) throw new Error('此 DSH 协议配置不受支持。');
  const credentialRef = llm.config.apiKeyEnv ?? 'DEEPSEEK_API_KEY';
  if (typeof credentialRef !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(credentialRef)) throw new Error('DSH 凭据引用格式无效。');
  if (credentialsDoc) {
    if (!YAML.isMap(credentialsDoc.contents) || credentialsDoc.get('version') !== 1 || (credentialsDoc.has('refs') && !YAML.isMap(credentialsDoc.get('refs')))) throw new Error('DSH 凭据库格式不受支持，未修改凭据。');
  }
  const key = credentialsDoc?.getIn(['refs', credentialRef]) ?? '';
  if (typeof key !== 'string') throw new Error('DSH 凭据不是有效的字符串。');
  const providerConfig = entries.find(row => row.name === '@deepseek-ai/dsh-credentials-local')?.config;
  if (providerConfig?.path || providerConfig?.dshHome) throw new Error('暂不支持 DSH 自定义凭据库路径，未修改任何文件。');
  return { baseURL: llm.config.baseURL ?? 'https://api.deepseek.com/anthropic',
    models: llm.config.models, model: agent.config.model ?? '', reasoningEffort: agent.config.reasoningEffort ?? '',
    provider, credentialRef, key, llmId: llm.id, agentId: agent.id, llmConfig: llm.config, agentConfig: agent.config,
    homeOverride: homeRows.some(row => row.id === llm.id || row.id === agent.id || row.insert), entries };
}
function editableConfig(doc, id) {
  let entry = findPatchEntry(doc, id);
  if (!entry) { doc.add(doc.createNode({ id, config: {} })); entry = findPatchEntry(doc, id); }
  if (!entry.has('config')) entry.set('config', doc.createNode({}));
  const config = entry.get('config');
  if (!YAML.isMap(config)) throw new Error('DSH 条目配置不是映射。');
  return config;
}
export function applyDshConnection({ baseLayers, homeRows, patchDoc, credentialsDoc, baseURL, models, model, reasoningEffort, key, managedRef }) {
  if (!patchDoc || !credentialsDoc) throw new Error('缺少 DSH 配置或凭据库，请先在 DSH 中完成一次 API 配置。');
  const current = readDshConnection({ baseLayers, homeRows, patchDoc, credentialsDoc });
  if (!current.llmId) throw new Error('DSH 尚未配置可管理的 API。');
  if (current.homeOverride) throw new Error('DSH 全局覆盖层修改了连接，请先在 DSH 中统一配置后再切换。');
  const ref = managedRef ?? current.credentialRef;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) throw new Error('DSH 凭据引用格式无效。');
  const mentions = (value, sought) => value === sought || !!value && typeof value === 'object' && Object.values(value).some(v => mentions(v, sought));
  if (key !== undefined && current.entries.some(row => row.id !== current.llmId && mentions(row.config, ref))) throw new Error('此凭据引用被其他 DSH 插件共用，已停止写入。');
  // A Cordis patch replaces config wholesale. Carry forward the effective
  // config when creating an override, including fields supplied by bundles.
  editableConfig(patchDoc, current.llmId);
  editableConfig(patchDoc, current.agentId);
  findPatchEntry(patchDoc, current.llmId).set('config', patchDoc.createNode(current.llmConfig));
  findPatchEntry(patchDoc, current.agentId).set('config', patchDoc.createNode(current.agentConfig));
  const llm = getPatchConfig(patchDoc, current.llmId), agent = getPatchConfig(patchDoc, current.agentId);
  for (const [field, value] of Object.entries({ baseURL, models })) if (value !== undefined) llm.set(field, value);
  if (key !== undefined) { llm.set('apiKeyEnv', ref); credentialsDoc.setIn(['refs', ref], key); }
  for (const [field, value] of Object.entries({ model, reasoningEffort })) if (value !== undefined) agent.set(field, value);
}
