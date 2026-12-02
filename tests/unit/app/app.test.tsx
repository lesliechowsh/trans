// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../../src/app/engine", async () => (await import("./engine-mock")).engineMock);

import App from "../../../src/app/App";
import { useAppStore } from "../../../src/app/store";
import {
  engineMock,
  installClipboardMock,
  resetEngineMock,
} from "./engine-mock";

const BANNED_JARGON_RE =
  /\b(kHz|dBc|Base45|RaptorQ|ZXing|WASM|AES-256-GCM|SHA-256|dBFS|SNR)\b|水滴|互调失真|发射电平|喷泉容错/i;

beforeEach(() => {
  resetEngineMock();
  installClipboardMock();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe("Trans (光传) minimalist 2-tab shell", () => {
  it("renders consumer-friendly UI with zero jargon, no mic UI, and no pre-send QR placeholder", async () => {
    const user = userEvent.setup();
    render(<App />);

    expect(screen.getByTestId("app-title")).toHaveTextContent("光传");
    expect(screen.queryByTestId("header-mic-status")).toBeNull();
    expect(screen.queryByTestId("receive-mode-acoustic")).toBeNull();
    expect(await screen.findByTestId("camera-video")).toBeInTheDocument();
    expect(screen.getByTestId("btn-light-listen")).toBeInTheDocument();
    expect(screen.getByTestId("history-list")).toHaveTextContent("暂无接收记录");
    expect(document.body.textContent ?? "").not.toMatch(BANNED_JARGON_RE);

    // Switch to Send tab: no pre-send QR canvas and no sound/optical channel toggle
    await user.click(screen.getByTestId("tab-send"));
    expect(await screen.findByTestId("send-textarea")).toBeInTheDocument();
    expect(screen.getByTestId("btn-send")).toHaveTextContent("生成二维码发送");
    expect(screen.queryByTestId("channel-acoustic")).toBeNull();
    expect(screen.queryByTestId("qr-canvas")).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(BANNED_JARGON_RE);

    // Open Settings and verify zero jargon + optical-only diagnostics
    await user.click(screen.getByTestId("settings-button"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByTestId("btn-acoustic-loopback")).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(BANNED_JARGON_RE);
    await user.click(screen.getByRole("button", { name: "关闭设置" }));

    // Switch back to Receive tab
    await user.click(screen.getByTestId("tab-receive"));
    expect(await screen.findByTestId("btn-light-listen")).toBeInTheDocument();
  });

  it("switches tabs cleanly without console errors", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const user = userEvent.setup();

    render(<App />);
    await user.click(screen.getByTestId("tab-send"));
    await waitFor(() => expect(useAppStore.getState().tab).toBe("send"));
    await user.click(screen.getByTestId("tab-receive"));
    await waitFor(() => expect(useAppStore.getState().tab).toBe("receive"));

    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("shows sending-preview and QR canvas during active optical send", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("tab-send"));
    await user.type(await screen.findByTestId("send-textarea"), "optical-preview-text");
    await user.click(screen.getByTestId("btn-send"));

    await waitFor(() => expect(engineMock.startOpticalSend).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("qr-canvas")).toBeInTheDocument();
    expect(screen.getByTestId("sending-preview")).toHaveTextContent("optical-preview-text");
    expect(document.body.textContent ?? "").not.toMatch(BANNED_JARGON_RE);
  });

  it("defaults autoCompress and autoCopy to false (100% lossless original by default)", () => {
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
