// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../../src/app/engine", async () => (await import("./engine-mock")).engineMock);

import App from "../../../src/app/App";
import { resetSoundReceiveForTests } from "../../../src/app/receive-service";
import { useAppStore } from "../../../src/app/store";
import type { ReceivedManifest } from "../../../src/app/types";
import {
  captureReceiveHandlers,
  engineMock,
  installClipboardMock,
  resetEngineMock,
} from "./engine-mock";

const manifest: ReceivedManifest = {
  msgId: 7,
  kind: "text",
  name: "clipboard.txt",
  mime: "text/plain",
  size: 12,
  total: 2,
  createdAt: 1_700_000_000_000,
  sha256: "b".repeat(64),
};

beforeEach(async () => {
  await resetSoundReceiveForTests();
  resetEngineMock();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe("receive flow", () => {
  it("shows incoming text, verifies it, and copies only on request", async () => {
    const user = userEvent.setup();
    const clip = installClipboardMock({ writeText: vi.fn().mockResolvedValue(undefined) });
    const captured = captureReceiveHandlers(engineMock);

    render(<App />);
    await user.click(screen.getByTestId("mode-receive"));
    await user.click(screen.getByTestId("btn-listen"));

    await waitFor(() => expect(captured.handlers).not.toBeNull());

    act(() => {
      captured.handlers!.onManifest?.(manifest);
      captured.handlers!.onProgress?.({ msgId: 7, received: 1, total: 2 });
      captured.handlers!.onComplete?.({
        manifest,
        data: new TextEncoder().encode("你好声传"),
      });
    });

    const card = await screen.findByTestId("incoming-message");
    await waitFor(() => expect(card).toHaveTextContent("你好声传"));
    expect(card).toHaveTextContent("已完成");
    // The badge must describe what actually happened, and it must also tell the
    // user that a broadcast channel can carry messages from anyone nearby.
    expect(card).toHaveTextContent("内容与发送端一致（SHA-256 已核对）");
    expect(card).toHaveTextContent("任何在场设备都可能发出类似消息");

    // autoCopy defaults to off: a stranger's broadcast must not silently
    // rewrite the clipboard.
    expect(clip.writeText).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "复制文本" }));
    await waitFor(() => expect(clip.writeText).toHaveBeenCalledWith("你好声传"));
    expect(engineMock.startSoundReceive).toHaveBeenCalledTimes(1);
  });

  it("auto-copies once the user opts in", async () => {
    const user = userEvent.setup();
    const clip = installClipboardMock({ writeText: vi.fn().mockResolvedValue(undefined) });
    const captured = captureReceiveHandlers(engineMock);

    render(<App />);
    await user.click(screen.getByTestId("mode-receive"));
    await user.click(screen.getByTestId("btn-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    act(() => {
      useAppStore.getState().updateSetting("autoCopy", true);
    });
    act(() => {
      captured.handlers!.onManifest?.(manifest);
      captured.handlers!.onComplete?.({ manifest, data: new TextEncoder().encode("你好声传") });
    });

    await waitFor(() => expect(clip.writeText).toHaveBeenCalledWith("你好声传"));
  });

  it("shows a card when completion arrives without any manifest event", async () => {
    // Receiver joined mid-cycle: every data chunk was heard before the looping
    // manifest. The assembler then emits `complete` directly. The UI must upsert
    // the card instead of patching a card that was never created.
    const user = userEvent.setup();
    installClipboardMock({ writeText: vi.fn().mockResolvedValue(undefined) });
    const captured = captureReceiveHandlers(engineMock);

    render(<App />);
    await user.click(screen.getByTestId("mode-receive"));
    await user.click(screen.getByTestId("btn-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    act(() => {
      captured.handlers!.onComplete?.({
        manifest,
        data: new TextEncoder().encode("你好声传"),
      });
    });

    const card = await screen.findByTestId("incoming-message");
    expect(card).toHaveTextContent("你好声传");
    expect(card).toHaveTextContent("已完成");
  });

  it("does not turn an unknown total into 100%", async () => {
    const user = userEvent.setup();
    installClipboardMock({ writeText: vi.fn().mockResolvedValue(undefined) });
    const captured = captureReceiveHandlers(engineMock);

    render(<App />);
    await user.click(screen.getByTestId("mode-receive"));
    await user.click(screen.getByTestId("btn-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    act(() => {
      // Symbols before the manifest: total is still unknown (0).
      captured.handlers!.onManifest?.(manifest);
      captured.handlers!.onProgress?.({ msgId: 7, received: 1, total: 0 });
    });

    const card = await screen.findByTestId("incoming-message");
    // Must not claim completion, and must not collapse the denominator to 1
    // (which would render a permanent 100%).
    expect(card).not.toHaveTextContent("100%");
    expect(card).not.toHaveTextContent("已完成");
  });

  it("stops the receive session with btn-stop", async () => {
    const captured = captureReceiveHandlers(engineMock);
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("mode-receive"));
    await user.click(screen.getByTestId("btn-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    const stopButton = await screen.findByTestId("btn-stop");
    await user.click(stopButton);

    await waitFor(() => expect(useAppStore.getState().listening).toBe(false));
  });
});
