/**
 * Oryn 云端模式的链路纪元与 hello。
 *
 * 本地 relay 每条链路只发一次 hello（`buildHello` 收养无人持有的附加并上报）；云端模式整段只有一个纪元，
 * register 与每个 `session.open` 都要一份完整 hello。`buildHello` 只报本次新收养的孤儿，所以这里改报
 * 该纪元当时持有的全部附加（含刚收养的），否则后发的 hello 会漏掉已附加的标签页，relay 把它们当成未附加。
 */
import type { ExtToRelayMessage } from "../../../coding-agent/src/tools/browser/relay/protocol";
import { heldTabs } from "./attachments";
import { buildHello, type RelayLink } from "./relay";

export type CloudHello = Extract<ExtToRelayMessage, { t: "hello" }>;

/** 云端模式的一个链路纪元：经它附加的标签页记在它名下。 */
export class CloudLink implements RelayLink {
	open = true;
}

/** 云端纪元 `link` 的完整 hello：`attachedTabIds` 是它此刻持有的全部附加。 */
export async function buildCloudHello(link: RelayLink): Promise<CloudHello> {
	const hello = (await buildHello(link)) as CloudHello;
	// buildHello 收养孤儿是同步收尾的最后一步，紧接着读持有表，中间没有 await。
	return { ...hello, attachedTabIds: heldTabs(link) };
}
