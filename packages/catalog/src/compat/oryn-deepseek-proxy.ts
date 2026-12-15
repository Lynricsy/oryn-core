/**
 * Oryn: a `deepseek` provider pointed at a third-party OpenAI-compatible relay.
 *
 * The `deepseekDirect` / `deepseekFamily` host classes match the provider id
 * `deepseek` regardless of `baseUrl`, and the provider rule adds DeepSeek's
 * `thinking: {type: "enabled"}` toggle to every model of it. A relay behind that
 * provider id (e.g. CodeHub) lists Claude, Gemini and GPT models too; DeepSeek's
 * toggle and thinking-off dialect (`thinking: {type: "disabled"}`) on those make
 * the relay reject the request (HTTP 422). Such a model only gets DeepSeek's
 * handling when its own identity is DeepSeek.
 */

/**
 * The provider id names DeepSeek, but the custom `baseUrl` is not a DeepSeek
 * host and the model is not a DeepSeek model.
 */
export function isForeignModelOnDeepseekProvider(
	baseUrl: string,
	hosts: { model: { deepseekFamily: boolean }; url: { deepseekFamily: boolean } },
	isDeepseekModel: boolean,
): boolean {
	return hosts.model.deepseekFamily && baseUrl !== "" && !hosts.url.deepseekFamily && !isDeepseekModel;
}
