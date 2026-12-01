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
  installClipboardMock();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe("diagnostics self-tests in SettingsSheet", () => {
  it("renders PASS and JSON details for acoustic and optical loopback self-tests", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("settings-button"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    expect(screen.getByTestId("acoustic-loopback-result")).toHaveTextContent("尚未运行");
    await user.click(screen.getByTestId("btn-acoustic-loopback"));

    await waitFor(() =>
      expect(screen.getByTestId("acoustic-loopback-result")).toHaveTextContent("PASS"),
    );
    expect(engineMock.runAcousticLoopback).toHaveBeenCalledTimes(1);
    const acousticDetails = screen
      .getByTestId("acoustic-loopback-result")
      .getAttribute("data-details");
    expect(acousticDetails).toContain('"pass":true');
    expect(acousticDetails).toContain('"leakageDbc":-82.4');

    await user.click(screen.getByTestId("btn-optical-loopback"));
    await waitFor(() =>
      expect(screen.getByTestId("optical-loopback-result")).toHaveTextContent("PASS"),
    );
    expect(engineMock.runOpticalLoopback).toHaveBeenCalledTimes(1);
    expect(
      screen.getByTestId("optical-loopback-result").getAttribute("data-details"),
    ).toContain('"pass":true');
  });

  it("renders FAIL when acoustic loopback reports failure", async () => {
    engineMock.runAcousticLoopback.mockResolvedValue({
      pass: false,
      transport: "acoustic",
      packetsSent: 1,
      packetsDecoded: 0,
      bytes: 0,
      durationMs: 12,
      leakageDbc: -50,
      detail: "未能在回环中解出超声波数据帧。",
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("settings-button"));
    await user.click(screen.getByTestId("btn-acoustic-loopback"));

    await waitFor(() =>
      expect(screen.getByTestId("acoustic-loopback-result")).toHaveTextContent("FAIL"),
    );
  });
});
