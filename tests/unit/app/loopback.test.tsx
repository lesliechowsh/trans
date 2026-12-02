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

describe("diagnostics self-test in SettingsSheet", () => {
  it("renders PASS and JSON details inside collapsed advanced diagnostics", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("settings-button"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    const diagnostics = screen.getByTestId("advanced-diagnostics");
    expect(diagnostics).not.toHaveAttribute("open");
    await user.click(diagnostics.querySelector("summary")!);
    expect(diagnostics).toHaveAttribute("open");

    expect(screen.getByTestId("optical-loopback-result")).toHaveTextContent("尚未检测");
    await user.click(screen.getByTestId("btn-optical-loopback"));
    await waitFor(() =>
      expect(screen.getByTestId("optical-loopback-result")).toHaveTextContent("PASS"),
    );
    expect(engineMock.runOpticalLoopback).toHaveBeenCalledTimes(1);
    expect(
      screen.getByTestId("optical-loopback-result").getAttribute("data-details"),
    ).toContain('"pass":true');
  });

  it("renders FAIL when optical loopback reports failure", async () => {
    engineMock.runOpticalLoopback.mockResolvedValue({
      pass: false,
      transport: "optical",
      packetsSent: 4,
      packetsDecoded: 1,
      bytes: 0,
      durationMs: 18,
      detail: "仅识别 1/4 帧，未能重组完整消息。",
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("settings-button"));
    const diagnostics = screen.getByTestId("advanced-diagnostics");
    await user.click(diagnostics.querySelector("summary")!);
    await user.click(screen.getByTestId("btn-optical-loopback"));

    await waitFor(() =>
      expect(screen.getByTestId("optical-loopback-result")).toHaveTextContent("FAIL"),
    );
  });
});
