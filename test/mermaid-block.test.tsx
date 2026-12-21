import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MarkdownBlock, ReviewComment } from "../src/shared/contracts";
import { MermaidBlock, normalizeSvgForXml, svgDataUri } from "../src/webview/MermaidBlock";

const sampleBlock: MarkdownBlock = {
  id: "block-mermaid-1",
  type: "code",
  index: 0,
  heading: "Outline",
  language: "mermaid",
  text: 'flowchart LR\n  A["Line 1\\nLine 2"] --> B["End"]',
  sourceStart: 0,
  sourceEnd: 46,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MermaidBlock SVG XML normalization", () => {
  it("returns input unchanged when document or XMLSerializer is unavailable", () => {
    const rawSvg = '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><p>A<br>B</p></foreignObject></svg>';

    expect(normalizeSvgForXml(rawSvg)).toBe(rawSvg);
    expect(svgDataUri(rawSvg)).toBe(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`);
  });

  it("serializes the parsed svg element via XMLSerializer before building the data URI", () => {
    const rawSvg = '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><p>Line 1<br>Line 2</p></foreignObject></svg>';
    const serializedSvg = '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><p xmlns="http://www.w3.org/1999/xhtml">Line 1<br />Line 2</p></foreignObject></svg>';
    const svgNode = { nodeName: "svg" };
    const querySelector = vi.fn(() => svgNode);
    const template = {
      innerHTML: "",
      content: { querySelector },
    };
    const createElement = vi.fn(() => template);
    const serializeToString = vi.fn(() => serializedSvg);

    vi.stubGlobal("document", { createElement });
    vi.stubGlobal(
      "XMLSerializer",
      class {
        serializeToString = serializeToString;
      },
    );

    expect(normalizeSvgForXml(rawSvg)).toBe(serializedSvg);
    expect(createElement).toHaveBeenCalledWith("template");
    expect(template.innerHTML).toBe(rawSvg);
    expect(querySelector).toHaveBeenCalledWith("svg");
    expect(serializeToString).toHaveBeenCalledWith(svgNode);
    expect(svgDataUri(rawSvg)).toBe(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(serializedSvg)}`);
  });

  it("falls back to the original string when no svg element is found", () => {
    const rawSvg = "<div>not an svg</div>";
    const serializeToString = vi.fn();

    vi.stubGlobal("document", {
      createElement: vi.fn(() => ({
        innerHTML: "",
        content: { querySelector: vi.fn(() => null) },
      })),
    });
    vi.stubGlobal(
      "XMLSerializer",
      class {
        serializeToString = serializeToString;
      },
    );

    expect(normalizeSvgForXml(rawSvg)).toBe(rawSvg);
    expect(serializeToString).not.toHaveBeenCalled();
  });

  it("renders loading state without comments and defaults to source when comments exist", () => {
    vi.stubGlobal("document", {
      body: { classList: { contains: () => false } },
    });

    const loadingHtml = renderToStaticMarkup(
      <MermaidBlock block={sampleBlock} comments={[]} onCommentClick={() => {}} />,
    );
    expect(loadingHtml).toContain("mermaid-block-shell");
    expect(loadingHtml).toContain("Rendering diagram…");

    const comment: ReviewComment = {
      id: "11111111-1111-4111-8111-111111111111",
      createdAt: "2026-12-21T00:00:00.000Z",
      block: { id: sampleBlock.id, type: sampleBlock.type, heading: sampleBlock.heading },
      selection: { quote: "Line 1", start: 19, end: 25, prefix: 'A["', suffix: "\\nLine 2" },
      body: "Check label wording.",
    };
    const sourceHtml = renderToStaticMarkup(
      <MermaidBlock block={sampleBlock} comments={[comment]} onCommentClick={() => {}} />,
    );
    expect(sourceHtml).toContain("Show diagram");
    expect(sourceHtml).toContain("<pre><code>");
  });
});
