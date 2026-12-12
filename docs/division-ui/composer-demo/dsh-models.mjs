// Offline snapshot of the installed DSH ACP model group. Route IDs and the
// provider's display name come from the catalog, never from the model name.
export const dshModels = [
    ['gpt-6-luna', 'GPT-6 Luna'],
    ['gpt-6.1-terra', 'GPT-6.1 Terra'],
    ['gpt-6.2-sol', 'GPT-6.2 Sol'],
    ['gpt-6.3-astra', 'GPT-6.3 Astra'],
    ['gpt-6-sol', 'GPT-6 Sol'],
    ['gpt-6.1-sol', 'GPT-6.1 Sol'],
    ['gpt-6-astra', 'GPT-6 Astra'],
    ['gpt-6.2-astra', 'GPT-6.2 Astra']
].map(([id, title]) => ({
    value: JSON.stringify(['openai', id]), title, provider: 'OpenAI Direct'
}));
