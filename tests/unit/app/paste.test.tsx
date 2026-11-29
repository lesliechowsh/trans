// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../../src/app/engine", async () => (await import("./engine-mock")).engineMock);

import App from "../../../src/app/App";
import { useAppStore } from "../../../src/app/store";
import { engineMock, installClipboardMock, resetEngineMock } from "./engine-mock";

beforeEach(() => {
  resetEngineMock();
  useAppStore.setState(useAppStore.getInitialState(), true);
  // These cases exercise paste/playback, not the audible-output gate.
  useAppStore.setState({ audibleCheck: { status: "passed", tone: "completed", reason: null } });
});

describe("send / paste flow", () => {
  it("fills the textarea from the clipboard paste button", async () => {
    const user = userEvent.setup();
    const clipboard = installClipboardMock({
      readText: vi.fn().mockResolvedValue("剪贴板里的问候：你好，声传！"),
    });
    render(<App />);

    await user.click(screen.getByTestId("mode-send"));
    await user.click(await screen.findByTestId("btn-paste-clipboard"));

    await waitFor(() =>
      expect(screen.getByTestId("send-textarea")).toHaveValue("剪贴板里的问候：你好，声传！"),
    );
    expect(clipboard.readText).toHaveBeenCalledTimes(1);
    expect(screen.getByText("已粘贴剪贴板文本")).toBeInTheDocument();
  });

  it("prepares and starts sound playback for typed text", async () => {
    const user = userEvent.setup();
    installClipboardMock();
    render(<App />);

    await user.click(screen.getByTestId("mode-send"));
    const textarea = await screen.findByTestId("send-textarea");
    await user.type(textarea, "hello sonicdrop");
    await user.click(screen.getByTestId("btn-send-text"));

    await waitFor(() =>
      expect(engineMock.prepareText).toHaveBeenCalledWith("hello sonicdrop", { transport: "sound" }),
    );
    await waitFor(() => expect(engineMock.startSoundSend).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("btn-stop")).toBeInTheDocument();
    expect(screen.getByTestId("send-progress")).toBeInTheDocument();
    expect(engineMock.estimateSoundDuration).toHaveBeenCalled();
  });
});
