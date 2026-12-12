/**
 * Oryn 云端模式：一个云端纪元会发出多份 hello（register、每个 session.open），每份都要报出它已持有的附加。
 */
import { afterEach, beforeEach, expect, it } from "bun:test";
import { attachmentEnded, releaseLink } from "../extension/worker/attachments";
import { buildCloudHello, CloudLink } from "../extension/worker/oryn-cloud-link";
import { runRelayRpc } from "../extension/worker/relay-rpc";
import { preserveChrome } from "./helpers/Ubrowserrel1";

let restoreChrome: () => void;
/** Chrome 上本扩展附加着的标签页。 */
let attached: Set<number>;
const links: CloudLink[] = [];

function cloudLink(): CloudLink {
	const link = new CloudLink();
	links.push(link);
	return link;
}

beforeEach(() => {
	restoreChrome = preserveChrome();
	attached = new Set();
	const store = { get: async () => ({}), set: async () => {}, remove: async () => {} };
	Reflect.set(globalThis, "chrome", {
		tabs: { query: async () => [] },
		storage: { session: store, local: store },
		debugger: {
			getTargets: async () => [...attached].map(tabId => ({ attached: true, tabId })),
			attach: async ({ tabId }: { tabId: number }) => {
				if (attached.has(tabId))
					throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`);
				attached.add(tabId);
			},
			detach: async ({ tabId }: { tabId: number }) => {
				if (!attached.delete(tabId)) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
				attachmentEnded(tabId);
			},
			sendCommand: async () => ({}),
		},
	});
});

afterEach(() => {
	for (const link of links.splice(0)) {
		link.open = false;
		releaseLink(link);
	}
	for (const tabId of attached) attachmentEnded(tabId);
	restoreChrome();
});

// 附加表是 worker 的模块级状态，同一进程里别的测试文件可能留下小编号的标签页，这里用不会撞上的编号。
it("每份 hello 都重报云端纪元收养的附加", async () => {
	// service worker 重启后 Chrome 仍替本扩展附加着这个标签页：第一份 hello 收养它
	attached.add(9101);
	const link = cloudLink();

	expect((await buildCloudHello(link)).attachedTabIds).toEqual([9101]);
	// 之后的 session.open 再发 hello：它已在这个纪元名下，照样要报
	expect((await buildCloudHello(link)).attachedTabIds).toEqual([9101]);
});

it("hello 报出经云端 RPC 附加的标签页，分离后不再报", async () => {
	const link = cloudLink();
	await runRelayRpc({ op: "attach", tabId: 9102 }, link);

	expect((await buildCloudHello(link)).attachedTabIds).toEqual([9102]);
	expect((await buildCloudHello(link)).attachedTabIds).toEqual([9102]);

	await runRelayRpc({ op: "detach", tabId: 9102 }, link);
	expect((await buildCloudHello(link)).attachedTabIds).toEqual([]);
});

it("新纪元只收养旧纪元释放后无人持有的附加", async () => {
	const old = cloudLink();
	await runRelayRpc({ op: "attach", tabId: 9103 }, old);
	old.open = false;
	releaseLink(old);

	const next = cloudLink();
	expect((await buildCloudHello(next)).attachedTabIds).toEqual([9103]);
	expect((await buildCloudHello(next)).attachedTabIds).toEqual([9103]);
});
