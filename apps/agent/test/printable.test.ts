import { describe, expect, it } from "vitest";
import { printable, printableLines } from "../src/printable";

const ESC = "\u001b";

describe("text from elsewhere, printed in a terminal", () => {
  it("cannot move the cursor, clear a line or start a new one", () => {
    expect(printable(`phone${ESC}[1A${ESC}[2K\rlaptop\nother`)).toBe("phone�[1A�[2K�laptop�other");
    expect(printable("a\u009b2Jb\u007f")).toBe("a�2Jb�");
  });

  it("cannot reverse what is written after it", () => {
    expect(printable("pdf.\u202egnp\u2066x")).toBe("pdf.�gnp�x");
  });

  it("is otherwise left alone, in any script", () => {
    for (const name of ["Robel’s iPhone", "ስልክ", "הטלפון שלי", "👩‍💻 desk"]) expect(printable(name)).toBe(name);
  });

  it("keeps its lines and tabs where a whole clip is shown", () => {
    expect(printableLines(`one\n\ttwo${ESC}[2J\r\nthree`)).toBe("one\n\ttwo�[2J\nthree");
  });
});
