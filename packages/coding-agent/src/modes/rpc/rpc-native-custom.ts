import { createRoot, effect, type Surface, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import { bubbleEvent, keypathOf, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { logger } from "@oh-my-pi/pi-utils";
import type { PendingExtensionRequest } from "./rpc-mode";
import type { RpcExtensionUIRequest, RpcNativeCustomRow } from "./rpc-types";

function readCustomRows(roots: readonly UiNode[]) {
	const rows: RpcNativeCustomRow[] = [];
	const buttons = new Map<string, UiNode<"button">>();
	const visit = (node: UiNode, depth: number): boolean => {
		if (depth > 12 || rows.length >= 64) return false;
		if (node.props().hidden) return true;
		switch (node.kind) {
			case "col":
			case "row":
			case "buttons":
				return node.children().every(child => visit(child, depth + 1));
			case "text": {
				const { text, spans } = (node as UiNode<"text">).props();
				rows.push({ kind: "text", text: (text ?? spans?.map(span => span.t).join("") ?? "").slice(0, 1024) });
				return true;
			}
			case "button": {
				const button = node as UiNode<"button">;
				const props = button.props();
				const label = props.text || props.aria || props.title;
				if (!label) return false;
				const id = String(node.id);
				buttons.set(id, button);
				rows.push({
					kind: "button",
					id,
					text: label.slice(0, 256),
					disabled: Boolean(props.disabled || props.busy),
				});
				return true;
			}
			default:
				return false;
		}
	};
	return roots.every(node => visit(node, 0)) && rows.length > 0 ? { rows, buttons } : undefined;
}

export function presentRpcNativeCustom(
	id: string,
	surface: Surface,
	pending: Map<string, PendingExtensionRequest>,
	output: (request: RpcExtensionUIRequest) => void,
	close: () => void,
	fail: (error: Error) => void,
	fallback: () => void,
): (() => void) | undefined {
	let view = readCustomRows(surface.dock());
	if (!view) return undefined;
	pending.set(id, {
		resolve: response => {
			if ("cancelled" in response && response.cancelled) return close();
			if (!("actionId" in response)) return;
			const button = view?.buttons.get(response.actionId);
			if (!button || button.props().disabled || button.props().busy) return;
			const path = pathTo(surface.dock(), button);
			if (!path.length) return;
			try {
				bubbleEvent(path, {
					type: "action",
					key: keypathOf(path),
					act: button.props().actions?.click ?? "click",
					mods: [],
				});
			} catch (cause) {
				logger.warn("Extension action failed", { error: String(cause) });
				fail(cause instanceof Error ? cause : new Error(String(cause)));
			}
		},
		reject: fail,
	});
	const stop = createRoot(dispose => {
		let previous = "";
		effect(() => {
			view = readCustomRows(surface.dock());
			if (!view) {
				queueMicrotask(fallback);
				return;
			}
			const rows = view.rows;
			const key = JSON.stringify(rows);
			if (key === previous) return;
			previous = key;
			untrack(() => output({ type: "extension_ui_request", id, method: "customView", rows }));
		});
		return dispose;
	});
	return () => {
		stop();
		pending.delete(id);
		output({ type: "extension_ui_request", id, method: "cancel", targetId: id });
	};
}
