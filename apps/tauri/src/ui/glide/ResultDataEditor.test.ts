//! #2863: a double click is the inspect gesture — glide's activation switch
//! (onCellActivated + reselect → autofocus overlay editor) is gated by the
//! click event's preventDefault, so the second mouseup of a double click
//! opens the inspector and nothing lands behind its scrim.
import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CellClickedEventArgs, Item } from "@glideapps/glide-data-grid";

const captured = vi.hoisted(() => ({
  props: null as Record<string, unknown> | null,
}));

// The DataEditor canvas itself needs a real DOM paint surface — the test
// exercises ResultDataEditor's click gating, so the editor is stubbed and
// captures the props it was rendered with.
vi.mock("@glideapps/glide-data-grid", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@glideapps/glide-data-grid")
  >();
  const React = await import("react");
  return {
    ...actual,
    DataEditor: React.forwardRef((props: Record<string, unknown>) => {
      captured.props = props;
      return null;
    }) as unknown as typeof actual.DataEditor,
  };
});

import { ResultDataEditor } from "./ResultDataEditor";

type ClickedProps = {
  onCellClicked: (cell: Item, event: CellClickedEventArgs) => void;
};

function renderEditor(overrides: Record<string, unknown> = {}): ClickedProps {
  captured.props = null;
  const props = {
    columns: ["id", "name"],
    rows: [
      ["1", "ada"],
      ["2", "bob"],
    ],
    width: 400,
    height: 200,
    theme: {},
    ...overrides,
  } as Parameters<typeof ResultDataEditor>[0];
  renderToStaticMarkup(createElement(ResultDataEditor, props));
  if (captured.props === null) throw new Error("DataEditor never rendered");
  return captured.props as unknown as ClickedProps;
}

function click(props: ClickedProps, isDoubleClick: boolean) {
  const preventDefault = vi.fn();
  props.onCellClicked(
    [1, 2],
    { isDoubleClick, preventDefault } as unknown as CellClickedEventArgs,
  );
  return preventDefault;
}

describe("ResultDataEditor double click (#2863)", () => {
  it("a single click activates the row only — no inspector, no preventDefault", () => {
    const inspect = vi.fn();
    const rowActivated = vi.fn();
    const props = renderEditor({
      onCellInspect: inspect,
      onRowActivated: rowActivated,
    });
    const preventDefault = click(props, false);
    expect(rowActivated).toHaveBeenCalledWith(2);
    expect(inspect).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it("a double click suppresses glide's activation and opens the inspector", () => {
    const inspect = vi.fn();
    const rowActivated = vi.fn();
    const props = renderEditor({
      onCellInspect: inspect,
      onRowActivated: rowActivated,
    });
    const preventDefault = click(props, true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenCalledWith(2, 1); // (row, col)
    expect(rowActivated).toHaveBeenCalledWith(2);
  });
});