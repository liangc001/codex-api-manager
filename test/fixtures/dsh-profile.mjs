export const fixture = {
  "patch": "# Fixture: preserve this comment\n- id: llm-deepseek\n  name: '@deepseek-ai/dsh-llm-deepseek-api-key'\n  config:\n    baseURL: https://old.example/v1\n    models:\n      - id: old-model\n        name: Old Model\n        contextWindow: 131072\n        maxTokens: 32768\n        inputModalities: [text]\n- id: agent-default-model\n  name: '@deepseek-ai/dsh-agent-default-model'\n  config:\n    provider: deepseek-official\n    model: old-model\n    reasoningEffort: max\n- id: unrelated\n  config:\n    keep: original\n",
  "credentials": "version: 1\nrecords:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      secret: fake-browser-grant\nrefs:\n  DEEPSEEK_API_KEY: fake-old-key\n"
};
