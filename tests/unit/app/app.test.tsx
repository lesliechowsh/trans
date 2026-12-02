// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../../src/app/engine", async () => (await import("./engine-mock")).engineMock);

import App from "../../../src/app/App";
import { resetAcousticReceiveForTests } from "../../../src/app/receive-service";
import { useAppStore } from "../../../src/app/store";
import {
  engineMock,
  installClipboardMock,
  makeAcousticSendController,
  preparedPayload,
  resetEngineMock,
  sampleAdvice,
} from "./engine-mock";

const BANNED_JARGON_RE =
  /\b(kHz|dBc|Base45|RaptorQ|ZXing|WASM|AES-256-GCM|SHA-256|dBFS|SNR)\b|水滴|互调失真|发射电平|喷泉容错/i;

beforeEach(async () => {
  await resetAcousticReceiveForTests();
  resetEngineMock();
  installClipboardMock();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe("SonicDrop minimalist 2-tab shell", () => {
  it("renders consumer-friendly UI with zero jargon and no pre-send QR placeholder", async () => {
    const user = userEvent.setup();
    render(<App />);

    expect(screen.getByTestId("app-title")).toHaveTextContent("声传");
    expect(await screen.findByTestId("btn-listen")).toBeInTheDocument();
    expect(screen.getByTestId("history-list")).toHaveTextContent("暂无接收记录");
    expect(document.body.textContent ?? "").not.toMatch(BANNED_JARGON_RE);

    // Switch Receive to Optical Scan mode
    await user.click(screen.getByTestId("receive-mode-optical"));
    expect(await screen.findByTestId("camera-video")).toBeInTheDocument();
    expect(screen.getByTestId("light-progress")).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toMatch(BANNED_JARGON_RE);

    // Switch to Send tab: no pre-send QR canvas even when optical is selected
    await user.click(screen.getByTestId("tab-send"));
    expect(await screen.findByTestId("send-textarea")).toBeInTheDocument();
    expect(screen.getByTestId("btn-send")).toBeInTheDocument();
    expect(screen.queryByTestId("qr-canvas")).toBeNull();

    await user.click(screen.getByTestId("channel-optical"));
    expect(screen.queryByTestId("qr-canvas")).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(BANNED_JARGON_RE);

    // Open Settings and verify zero jargon
    await user.click(screen.getByTestId("settings-button"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toMatch(BANNED_JARGON_RE);
    await user.click(screen.getByRole("button", { name: "关闭设置" }));

    // Switch back to Receive tab
    await user.click(screen.getByTestId("tab-receive"));
    expect(await screen.findByTestId("receive-mode-acoustic")).toBeInTheDocument();
  });

  it("switches tabs and modes cleanly without console errors", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const user = userEvent.setup();

    render(<App />);
    await user.click(screen.getByTestId("receive-mode-optical"));
    await user.click(screen.getByTestId("receive-mode-acoustic"));
    await user.click(screen.getByTestId("tab-send"));
    await user.click(screen.getByTestId("channel-optical"));
    await user.click(screen.getByTestId("channel-acoustic"));

    await waitFor(() => expect(useAppStore.getState().tab).toBe("send"));
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("honors sound-send button in auto mode even when SD3 envelope pushes advice above 120 B", async () => {
    const user = userEvent.setup();
    const url60 = "https://sonicdrop.local/auto-sound-check?token=1234567890";
    engineMock.preparePayload.mockResolvedValueOnce({
      ...preparedPayload,
      textPreview: url60,
      metadata: {
        ...preparedPayload.metadata,
        originalBytes: url60.length,
        compressedBytes: 147,
      },
      advice: {
        ...sampleAdvice,
        recommended: "optical",
        acousticAllowed: true,
      },
    });

    render(<App />);
    await user.click(screen.getByTestId("tab-send"));
    const input = await screen.findByTestId("send-textarea");
    await user.type(input, url60);

    expect(screen.getByTestId("btn-send")).toHaveTextContent("声音发送");
    await user.click(screen.getByTestId("btn-send"));

    await waitFor(() => expect(engineMock.startAcousticSend).toHaveBeenCalledTimes(1));
    expect(engineMock.startOpticalSend).not.toHaveBeenCalled();
    expect(screen.queryByTestId("qr-canvas")).toBeNull();
  });

  it("shows sending-preview during active acoustic & optical send and transitions to acknowledged state on ACK", async () => {
    const user = userEvent.setup();
    let capturedOpts: {
      onProgress?: (p: {
        frameIndex: number;
        frameCount: number;
        cycle: number;
        totalCycles: number | null;
        elapsedSec: number;
        estimatedSec: number;
        singleFrame: boolean;
        phase?: "sending" | "waiting-ack";
        roundElapsedSec: number;
        roundDurationSec: number;
      }) => void;
      onAcknowledged?: () => void;
    } | null = null;

    engineMock.startAcousticSend.mockImplementationOnce(async (_payload, opts) => {
      capturedOpts = opts;
      return makeAcousticSendController();
    });

    render(<App />);
    await user.click(screen.getByTestId("tab-send"));
    await user.type(await screen.findByTestId("send-textarea"), "preview-ack-message");
    await user.click(screen.getByTestId("btn-send"));

    await waitFor(() => expect(engineMock.startAcousticSend).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("sending-preview")).toHaveTextContent("preview-ack-message");
    expect(screen.getByTestId("send-progress")).toHaveTextContent("正在静音发送 · 第 1 轮");
    expect(document.body.textContent ?? "").not.toMatch(BANNED_JARGON_RE);

    act(() => {
      capturedOpts?.onProgress?.({
        frameIndex: 0,
        frameCount: 1,
        cycle: 0,
        totalCycles: 8,
        elapsedSec: 4.5,
        estimatedSec: 4.5,
        singleFrame: true,
        phase: "waiting-ack",
        roundElapsedSec: 4.5,
        roundDurationSec: 4.5,
      });
    });
    expect(screen.getByTestId("send-progress")).toHaveTextContent("正在等待对方确认…");

    act(() => {
      capturedOpts?.onAcknowledged?.();
    });

    const ackCard = await screen.findByTestId("send-acknowledged");
    expect(ackCard).toHaveTextContent("对方已收到");
    expect(ackCard).toHaveTextContent("preview-ack-message");
    expect(document.body.textContent ?? "").not.toMatch(BANNED_JARGON_RE);

    // Return to compose view and verify sending-preview during active optical send
    await user.click(screen.getByTestId("btn-send-next"));
    const textarea = await screen.findByTestId("send-textarea");
    expect(textarea).toHaveValue("");

    await user.click(screen.getByTestId("channel-optical"));
    await user.type(textarea, "optical-preview-text");
    await user.click(screen.getByTestId("btn-send"));

    await waitFor(() => expect(engineMock.startOpticalSend).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("sending-preview")).toHaveTextContent("optical-preview-text");
    expect(document.body.textContent ?? "").not.toMatch(BANNED_JARGON_RE);
  });

  it("defaults autoCompress to false (100% lossless original by default)", () => {
    expect(useAppStore.getState().settings.autoCompress).toBe(false);
    expect(useAppStore.getState().settings.autoCopy).toBe(false);
  });

  it("displays 离线可用 pill in header when browser goes offline", async () => {
    render(<App />);
    expect(screen.queryByTestId("offline-badge")).toBeNull();

    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(await screen.findByTestId("offline-badge")).toHaveTextContent("离线可用");

    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(screen.queryByTestId("offline-badge")).toBeNull());
  });
});
