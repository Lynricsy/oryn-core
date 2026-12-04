//! Oryn: terminal image control strings are not visible output.
//!
//! Kitty APC (`ESC _ G …`) and sixel DCS (`ESC P … q …`) frames, ended by ST
//! (`ESC \` or C1 U+009C), carry an image's base64 or pixel payload. The bash
//! tool removes them from what it shows (`TerminalGraphicsDecoder`, whose rules
//! this mirrors, C1 forms U+009F / U+0090 / U+009C included), and tool
//! commands such as `generate_image` deliver their images to the bash result
//! through them. Kept in the replay journal, one inline image (megabytes)
//! fills its output budget, evicts the real output, and rides along in every
//! trace snapshot (tool update frames, the persisted `details.trace`). See
//! `ORYN.md`.

use std::ops::Range;

use bstr::ByteSlice;

/// Longest `ESC P [0-9;]*` prefix held across writes while waiting for a sixel
/// `q`; anything longer is plain text (the bash tool's decoder uses the same
/// bound).
const INTRODUCER_HOLD: usize = 64;
/// UTF-8 lead byte of the C1 controls U+0080..U+00BF; the journal sees text as
/// UTF-8, so C1 APC / DCS / ST arrive as `C2 9F`, `C2 90`, `C2 9C`.
const C1_LEAD: u8 = 0xc2;
const C1_APC: u8 = 0x9f;
const C1_DCS: u8 = 0x90;
const C1_ST: u8 = 0x9c;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum State {
	#[default]
	Ground,
	/// Inside a frame: bytes are dropped through ST (`ESC \` or U+009C).
	Frame,
	/// Inside a frame, right after an `ESC` that ended the previous write.
	FrameEsc,
	/// Inside a frame, right after a C1 lead byte that ended the previous write.
	FrameC1,
}

/// Strips image control strings from one visible stream across write
/// boundaries. `W` is the writer of a write (its time and producer), handed
/// back with every visible run.
#[derive(Debug)]
pub(super) struct GraphicsFilter<W> {
	state:       State,
	/// A possible introducer cut by the write boundary.
	held:        Vec<u8>,
	/// The writer of the first held byte.
	held_writer: Option<W>,
}

impl<W> Default for GraphicsFilter<W> {
	fn default() -> Self {
		Self { state: State::default(), held: Vec::new(), held_writer: None }
	}
}

enum Introducer {
	/// A frame whose payload starts at this offset.
	Frame(usize),
	/// The buffer ends before the introducer is decided.
	Partial,
	/// Any other escape sequence (colors, cursor movement): visible output.
	Other,
}

/// Classify the sequence at `buf[at]`, an `ESC` or a C1 lead byte.
fn introducer(buf: &[u8], at: usize) -> Introducer {
	enum Kind {
		Apc,
		Dcs,
	}
	let kind = match (buf[at], buf.get(at + 1)) {
		(_, None) => return Introducer::Partial,
		(0x1b, Some(b'_')) | (C1_LEAD, Some(&C1_APC)) => Kind::Apc,
		(0x1b, Some(b'P')) | (C1_LEAD, Some(&C1_DCS)) => Kind::Dcs,
		_ => return Introducer::Other,
	};
	let body = at + 2;
	match kind {
		Kind::Apc => match buf.get(body) {
			None => Introducer::Partial,
			Some(b'G') => Introducer::Frame(body + 1),
			Some(_) => Introducer::Other,
		},
		Kind::Dcs => {
			let mut cursor = body;
			while buf
				.get(cursor)
				.is_some_and(|&byte| byte.is_ascii_digit() || byte == b';')
			{
				cursor += 1;
			}
			match buf.get(cursor) {
				None if buf.len() - at <= INTRODUCER_HOLD => Introducer::Partial,
				Some(b'q') => Introducer::Frame(cursor + 1),
				_ => Introducer::Other,
			}
		},
	}
}

/// Whether `bytes` can contain (the start of) an image introducer. Output
/// without one, colored output included, skips the filter without copying.
pub(super) fn may_hold_graphics(bytes: &[u8]) -> bool {
	let mut from = 0;
	while let Some(offset) = bytes[from..].find_byteset([0x1b, C1_LEAD]) {
		let at = from + offset;
		let next = bytes.get(at + 1).copied();
		let candidate = match bytes[at] {
			0x1b => matches!(next, None | Some(b'_' | b'P')),
			_ => matches!(next, None | Some(C1_APC | C1_DCS)),
		};
		if candidate {
			return true;
		}
		from = at + 1;
	}
	false
}

impl<W: Copy> GraphicsFilter<W> {
	/// No frame open and nothing held: the filter can be dropped.
	pub(super) fn is_idle(&self) -> bool {
		self.state == State::Ground && self.held.is_empty()
	}

	/// Feed one write by `writer`; `emit` receives the visible runs in order,
	/// each with the writer of its bytes.
	pub(super) fn feed(&mut self, bytes: &[u8], writer: W, mut emit: impl FnMut(W, &[u8])) {
		let held = std::mem::take(&mut self.held);
		let held_writer = self.held_writer.take();
		let joined;
		let buf: &[u8] = if held.is_empty() {
			bytes
		} else {
			joined = [held.as_slice(), bytes].concat();
			&joined
		};
		let split = held.len();
		// Bytes before `split` were written by `held_writer`, the rest by
		// `writer`.
		let mut visible_run = |range: Range<usize>| {
			let held_end = split.min(range.end);
			if let Some(held) = held_writer
				&& range.start < held_end
			{
				emit(held, &buf[range.start..held_end]);
			}
			let from = range.start.max(split);
			if from < range.end {
				emit(writer, &buf[from..range.end]);
			}
		};

		let mut visible = 0;
		let mut cursor = 0;
		while cursor < buf.len() {
			match self.state {
				State::FrameEsc | State::FrameC1 => {
					let terminator = if self.state == State::FrameEsc {
						b'\\'
					} else {
						C1_ST
					};
					self.state = State::Frame;
					if buf[cursor] == terminator {
						self.state = State::Ground;
						cursor += 1;
						visible = cursor;
					}
				},
				State::Frame => match buf[cursor..].find_byteset([0x1b, C1_LEAD]) {
					None => cursor = buf.len(),
					Some(offset) => {
						let at = cursor + offset;
						let terminator = if buf[at] == 0x1b { b'\\' } else { C1_ST };
						match buf.get(at + 1) {
							None => {
								self.state = if buf[at] == 0x1b {
									State::FrameEsc
								} else {
									State::FrameC1
								};
								cursor = buf.len();
							},
							Some(&byte) if byte == terminator => {
								self.state = State::Ground;
								cursor = at + 2;
								visible = cursor;
							},
							Some(_) => cursor = at + 1,
						}
					},
				},
				State::Ground => match buf[cursor..].find_byteset([0x1b, C1_LEAD]) {
					None => cursor = buf.len(),
					Some(offset) => {
						let at = cursor + offset;
						match introducer(buf, at) {
							Introducer::Other => cursor = at + 1,
							Introducer::Partial => {
								visible_run(visible..at);
								self.held = buf[at..].to_vec();
								self.held_writer = Some(match held_writer {
									Some(held) if at < split => held,
									_ => writer,
								});
								visible = buf.len();
								cursor = buf.len();
							},
							Introducer::Frame(payload) => {
								visible_run(visible..at);
								self.state = State::Frame;
								cursor = payload;
							},
						}
					},
				},
			}
		}
		if self.state == State::Ground {
			visible_run(visible..buf.len());
		}
	}

	/// End of the stream: an introducer cut by the last write was plain text.
	/// An unterminated frame is dropped.
	pub(super) fn finish(self) -> Option<(W, Vec<u8>)> {
		let writer = self.held_writer?;
		(!self.held.is_empty()).then_some((writer, self.held))
	}
}

#[cfg(test)]
mod tests {
	use bstr::ByteSlice;

	use super::super::{HISTORY_OUTPUT_BYTES, HistoryData, Journal};

	fn journaled(journal: &Journal) -> Vec<u8> {
		journal
			.entries
			.iter()
			.flat_map(|entry| match &entry.data {
				HistoryData::Output { text, .. } => text.to_vec(),
				_ => Vec::new(),
			})
			.collect()
	}

	fn write_in_chunks(journal: &mut Journal, bytes: &[u8], size: usize) {
		for (index, chunk) in bytes.chunks(size).enumerate() {
			journal.output(index as u64 + 1, 0, None, 1, chunk, None);
		}
	}

	#[test]
	fn image_control_strings_are_not_visible_output_at_any_write_boundary() {
		let kitty = "\x1b_Ga=T,t=d,f=100,q=2,m=1;QUFBQUFB\x1b\\\x1b_Gm=0;QkJC\x1b\\";
		let sixel = "\x1bP0;1q\"1;1;2;2#0;2;0;0;0#0~~\x1b\\";
		let stream =
			format!("before \x1b[31mred\x1b[0m\n{kitty}mid\n{sixel}after \x1b_Xnot-graphics\x1b\\\n");
		let visible = "before \x1b[31mred\x1b[0m\nmid\nafter \x1b_Xnot-graphics\x1b\\\n";
		for size in [1, 2, 3, 5, 7, 64, stream.len()] {
			let mut journal = Journal::default();
			write_in_chunks(&mut journal, stream.as_bytes(), size);
			assert!(!journal.finish_output(u64::MAX, 0, 1), "chunk size {size}");
			assert_eq!(
				journaled(&journal).as_bstr(),
				visible.as_bytes().as_bstr(),
				"chunk size {size}"
			);
			assert!(journal.graphics.is_empty(), "chunk size {size}");
		}
	}

	/// The bash tool's decoder also ends a frame at C1 ST (U+009C) and opens
	/// one at C1 APC / DCS (U+009F `G`, U+0090 … `q`); text after a C1 ST must
	/// survive, and other Latin-1 text sharing the `C2` lead byte stays visible.
	#[test]
	fn c1_forms_match_the_bash_tool_decoder() {
		let stream = "a\u{a9}\u{a0}b\n\x1b_Ga=T,f=100;QUFB\u{9c}tail after C1 \
		              ST\n\u{9f}Ga=T;QkJC\u{9c}x\n\u{90}1;1q#0~\x1b\\y\n\u{9f}Xkept\u{9c}\n";
		let visible = "a\u{a9}\u{a0}b\ntail after C1 ST\nx\ny\n\u{9f}Xkept\u{9c}\n";
		for size in [1, 2, 3, 5, stream.len()] {
			let mut journal = Journal::default();
			write_in_chunks(&mut journal, stream.as_bytes(), size);
			journal.finish_output(u64::MAX, 0, 1);
			assert_eq!(
				journaled(&journal).as_bstr(),
				visible.as_bytes().as_bstr(),
				"chunk size {size}"
			);
			assert!(journal.graphics.is_empty(), "chunk size {size}");
		}
	}

	#[test]
	fn inline_image_does_not_evict_real_output() {
		let payload = "A".repeat(3 * HISTORY_OUTPUT_BYTES / 2);
		let stream = format!("first line\n\x1b_Ga=T,t=d,f=100,q=2;{payload}\x1b\\last line\n");
		let mut journal = Journal::default();
		write_in_chunks(&mut journal, stream.as_bytes(), 64 * 1024);
		assert_eq!(journaled(&journal).as_bstr(), b"first line\nlast line\n".as_bstr());
		assert!(!journal.truncated);
	}

	#[test]
	fn introducer_cut_by_the_last_write_is_plain_text() {
		let mut journal = Journal::default();
		journal.output(1, 0, None, 1, b"x\x1b_", None);
		assert_eq!(journaled(&journal).as_bstr(), b"x".as_bstr());
		assert!(journal.finish_output(2, 0, 1));
		assert_eq!(journaled(&journal).as_bstr(), b"x\x1b_".as_bstr());
	}
}
