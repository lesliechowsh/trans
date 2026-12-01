// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../../src/app/engine", async () => (await import("./engine-mock")).engineMock);

import App from "../../../src/app/App";
import { resetAcousticReceiveForTests } from "../../../src/app/receive-service";
import { useAppStore } from "../../../src/app/store";
import {
  captureAcousticReceiveHandlers,
  engineMock,
  installClipboardMock,
  preparedPayload,
  resetEngineMock,
} from "./engine-mock";

beforeEach(async () => {
  await resetAcousticReceiveForTests();
  resetEngineMock();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe("receive flow", () => {
  it("surfaces SHA-256 verified text and copies only on explicit user click by default", async () => {
    const user = userEvent.setup();
    const clip = installClipboardMock({ writeText: vi.fn().mockResolvedValue(undefined) });
    const captured = captureAcousticReceiveHandlers(engineMock);

    render(<App />);
    await user.click(screen.getByTestId("btn-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    act(() => {
      captured.handlers!.onEnvelope?.(new Uint8Array([0x53, 0x44, 0x33, 0x01]), 7);
    });

    const card = await screen.findByTestId("incoming-message");
    await waitFor(() => expect(card).toHaveTextContent("你好声传"));
    expect(card).toHaveTextContent("已完成");
    expect(card).toHaveTextContent("内容与发送端一致（SHA-256 已核对）");
    expect(card).toHaveTextContent("任何在场设备都可能发出类似消息");

    expect(clip.writeText).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "复制文本" }));
    await waitFor(() => expect(clip.writeText).toHaveBeenCalledWith("你好声传"));
  });

  it("auto-copies text only when user explicitly opts in", async () => {
    const user = userEvent.setup();
    const clip = installClipboardMock({ writeText: vi.fn().mockResolvedValue(undefined) });
    const captured = captureAcousticReceiveHandlers(engineMock);

    render(<App />);
    await user.click(screen.getByTestId("btn-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    act(() => {
      useAppStore.getState().updateSetting("autoCopy", true);
    });
    act(() => {
      captured.handlers!.onEnvelope?.(new Uint8Array([0x53, 0x44, 0x33, 0x01]), 8);
    });

    await waitFor(() => expect(clip.writeText).toHaveBeenCalledWith("你好声传"));
  });

  it("handles encrypted envelopes with inline passphrase unlock and wrong-passphrase error", async () => {
    const user = userEvent.setup();
    installClipboardMock();
    const captured = captureAcousticReceiveHandlers(engineMock);

    engineMock.inspectIncomingEnvelope.mockReturnValue({
      metadata: { ...preparedPayload.metadata, encrypted: true, name: "secret.txt" },
      needsPassphrase: true,
      sha256: preparedPayload.sha256,
    });
    engineMock.unpackIncomingEnvelope
      .mockResolvedValueOnce({
        ok: false,
        wrongPassphrase: true,
        message: "口令不正确，请重新输入。",
      })
      .mockResolvedValueOnce({
        ok: true,
        payload: {
          metadata: { ...preparedPayload.metadata, encrypted: true, name: "secret.txt" },
          data: new TextEncoder().encode("top-secret-42"),
          text: "top-secret-42",
          sha256: preparedPayload.sha256,
        },
        subkind: "text",
      });

    render(<App />);
    await user.click(screen.getByTestId("btn-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    act(() => {
      captured.handlers!.onEnvelope?.(new Uint8Array([0x53, 0x44, 0x33, 0x01, 0x02]), 9);
    });

    const input = await screen.findByTestId("unlock-passphrase-input");
    await user.type(input, "wrong");
    await user.click(screen.getByTestId("btn-unlock-item"));
    expect(await screen.findByTestId("unlock-error")).toHaveTextContent("口令不正确");

    await user.clear(input);
    await user.type(input, "correct-pass");
    await user.click(screen.getByTestId("btn-unlock-item"));
    await waitFor(() =>
      expect(screen.getByTestId("incoming-message")).toHaveTextContent("top-secret-42"),
    );
  });

  it("runs the 2-second ultrasonic hardware self-check and displays diagnosis", async () => {
    const user = userEvent.setup();
    installClipboardMock();
    render(<App />);

    await user.click(screen.getByTestId("btn-hw-check"));
    const result = await screen.findByTestId("hw-check-result");
    expect(result).toHaveTextContent("麦克风就绪");
  });

  it("stops acoustic listening with btn-stop", async () => {
    const user = userEvent.setup();
    const captured = captureAcousticReceiveHandlers(engineMock);
    render(<App />);

    await user.click(screen.getByTestId("btn-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    await user.click(await screen.findByTestId("btn-stop"));
    await waitFor(() => expect(useAppStore.getState().listening).toBe(false));
  });
});
