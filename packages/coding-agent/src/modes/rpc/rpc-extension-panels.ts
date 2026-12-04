import { createRoot, createSurface, effect, signal, untrack } from "@oh-my-pi/pi-tui";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { logger } from "@oh-my-pi/pi-utils";
import type { ExtensionUiFactory } from "../../extensibility/extensions/render-types";
import { extensionOutput, extensionTheme } from "../../ui/extensions/render-output";

const PANEL_COLUMNS = 80;
const PANEL_ROWS = 24;
const PANEL_CHAR_LIMIT = 12_000;

export function renderRpcExtensionPanel(factory: ExtensionUiFactory, publish: (lines: string[]) => void): () => void {
	const revision = signal(0);
	const surface = createSurface(() => {
		const output = factory(
			{
				requestRender: () => revision.set(revision.peek() + 1),
				size: () => ({ columns: PANEL_COLUMNS, rows: PANEL_ROWS }),
				suspend: async run => run(),
			},
			extensionTheme(currentTheme()),
		);
		return { dock: extensionOutput(output, { revision }) };
	});
	const stop = createRoot(dispose => {
		let previous = "";
		effect(() => {
			const theme = currentTheme();
			try {
				const text = surface
					.dock()
					.flatMap(node => renderBlock(node, PANEL_COLUMNS, { theme }).rows)
					.slice(0, PANEL_ROWS)
					.join("\n")
					.slice(0, PANEL_CHAR_LIMIT);
				if (text !== previous) {
					previous = text;
					untrack(() => publish(text ? text.split("\n") : []));
				}
			} catch (cause) {
				logger.warn("Extension panel could not be rendered", { error: String(cause) });
			}
		});
		return dispose;
	});
	return () => {
		stop();
		surface.dispose();
	};
}
