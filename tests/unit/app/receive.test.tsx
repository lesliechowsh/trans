// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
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
  it("surfaces verified text and copies only on explicit user click by default", async () => {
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
    expect(card).toHaveTextContent("已收到");
    expect(card).toHaveTextContent("已完整校验");
    expect(card).toHaveTextContent("请确认来自你自己的设备后再打开或复制");

    expect(clip.writeText).not.toHaveBeenCalled();
    await user.click(within(card).getByRole("button", { name: "复制" }));
    await waitFor(() => expect(clip.writeText).toHaveBeenCalledWith("你好声传"));
  });

  it("handles compact-text payloads directly via onPayload", async () => {
    const user = userEvent.setup();
    installClipboardMock();
    const captured = captureAcousticReceiveHandlers(engineMock);

    render(<App />);
    await user.click(screen.getByTestId("btn-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    act(() => {
      captured.handlers!.onPayload?.(
        {
          metadata: { ...preparedPayload.metadata, name: undefined },
          data: new TextEncoder().encode("fast-text-123"),
          text: "fast-text-123",
          sha256: "c".repeat(64),
        },
        42,
      );
    });

    const card = await screen.findByTestId("incoming-message");
    await waitFor(() => expect(card).toHaveTextContent("fast-text-123"));
  });

  it("primes audio on listen click and emits silent ACK when ackTag is provided", async () => {
    const user = userEvent.setup();
    installClipboardMock();
    const captured = captureAcousticReceiveHandlers(engineMock);

    render(<App />);
    await user.click(screen.getByTestId("btn-listen"));
    expect(engineMock.primeAudio).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    act(() => {
      captured.handlers!.onPayload?.(
        {
          metadata: { ...preparedPayload.metadata, name: undefined },
          data: new TextEncoder().encode("ack-me"),
          text: "ack-me",
          sha256: "d".repeat(64),
        },
        99,
        0x1234,
      );
    });

    await waitFor(() => expect(engineMock.emitAcousticAck).toHaveBeenCalledWith(0x1234));
    expect(await screen.findByTestId("incoming-message")).toHaveTextContent("ack-me");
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

  it("handles encrypted envelopes with inline password unlock and wrong-password error", async () => {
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
        message: "密码不正确，请重新输入。",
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
    expect(await screen.findByTestId("unlock-error")).toHaveTextContent("密码不正确");

    await user.clear(input);
    await user.type(input, "correct-pass");
    await user.click(screen.getByTestId("btn-unlock-item"));
    await waitFor(() =>
      expect(screen.getByTestId("incoming-message")).toHaveTextContent("top-secret-42"),
    );
  });

  it("shows silent background mic hint and allows one-tap switch to optical scan", async () => {
    const user = userEvent.setup();
    installClipboardMock();
    const captured = captureAcousticReceiveHandlers(engineMock);

    render(<App />);
    await user.click(screen.getByTestId("btn-listen"));
    await waitFor(() => expect(captured.handlers).not.toBeNull());

    act(() => {
      captured.handlers!.onHardwareHint?.("当前环境噪音较大或设备麦克风受限，建议直接用「扫码接收」");
    });

    const hint = await screen.findByTestId("mic-hint");
    expect(hint).toHaveTextContent("建议直接用「扫码接收」");

    await user.click(screen.getByRole("button", { name: "切换扫码接收" }));
    expect(await screen.findByTestId("camera-video")).toBeInTheDocument();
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
