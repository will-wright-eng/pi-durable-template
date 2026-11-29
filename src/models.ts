import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { cloudflareAIGatewayProvider } from "@earendil-works/pi-ai/providers/cloudflare-ai-gateway";
import { type FauxResponseFactory, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ModelRef } from "@earendil-works/pi-durable";

export type ModelAccess = { readonly models: Models; readonly model: ModelRef };

const GATEWAY = "cloudflare-ai-gateway";
const GATEWAY_ENV = ["CLOUDFLARE_API_KEY", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID", "AGENT_MODEL"] as const;

/** pi-ai's Cloudflare AI Gateway provider builds the gateway URL and the `cf-aig-authorization` header from the environment. */
export function gatewayModels(env: NodeJS.ProcessEnv = process.env): ModelAccess {
	const missing = GATEWAY_ENV.filter((name) => !env[name]);
	if (missing.length > 0) throw new Error(`${missing.join(", ")} not set (see .env.example)`);
	const models = createModels();
	models.setProvider(cloudflareAIGatewayProvider());
	const modelId = env.AGENT_MODEL as string;
	if (models.getModel(GATEWAY, modelId) === undefined) {
		const known = models
			.getModels()
			.filter((model) => model.provider === GATEWAY)
			.map((model) => model.id);
		throw new Error(`AGENT_MODEL "${modelId}" is not a Cloudflare AI Gateway model. Known ids:\n  ${known.join("\n  ")}`);
	}
	return { models, model: { provider: GATEWAY, modelId } };
}

/** The faux provider consumes one queued response per request, so the script is queued once per possible request. */
export function scriptedModels(script: FauxResponseFactory, requests = 256): ModelAccess {
	const faux = fauxProvider({});
	faux.setResponses(Array.from({ length: requests }, () => script));
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	return { models, model: { provider: model.provider, modelId: model.id } };
}
