import type { ComponentChildren } from "preact";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../react/Modal", () => ({
    default: ({ children, title }: { children: ComponentChildren, title: string }) => (
        <div role="dialog" aria-label={title}>{children}</div>
    )
}));
vi.mock("../../../services/i18n", () => ({ t: (key: string) => key }));

import { TutorialDialog } from "./IllustrationDialogs";

describe("TutorialDialog", () => {
    const container = document.createElement("div");
    afterEach(() => act(() => render(null, container)));

    it("plays the bundled video in the page, with controls and a picture to start from", () => {
        act(() => render(<TutorialDialog onClose={() => {}} />, container));

        expect(container.querySelector("[role=dialog]")?.getAttribute("aria-label")).toBe("illustration.tutorial_title");
        const video = container.querySelector("video");
        expect(video?.getAttribute("src")).toContain("tutorial.mp4");
        expect(video?.getAttribute("poster")).toContain("tutorial.jpg");
        expect(video?.hasAttribute("controls")).toBe(true);
        expect(video?.hasAttribute("playsinline") || video?.playsInline).toBe(true);
    });
});
