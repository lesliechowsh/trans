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

describe("self-tests", () => {
  it("renders PASS for the sound and light loopback self-tests", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("settings-button"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    const soundButton = screen.getByTestId("btn-loopback");
    expect(screen.getByTestId("loopback-result")).toHaveTextContent("尚未运行");
    await user.click(soundButton);

    await waitFor(() =>
      expect(screen.getByTestId("loopback-result")).toHaveTextContent("PASS"),
    );
    expect(engineMock.runLoopback).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("loopback-result").getAttribute("data-details")).toContain(
      '"pass":true',
    );

    await user.click(screen.getByTestId("btn-light-loopback-settings"));
    await waitFor(() =>
      expect(screen.getByTestId("light-loopback-result-settings")).toHaveTextContent("PASS"),
    );
    expect(engineMock.runLightLoopback).toHaveBeenCalledTimes(1);
  });

  it("shows FAIL when the loopback report fails", async () => {
    engineMock.runLoopback.mockResolvedValue({
      pass: false,
      transport: "sound",
      packetsSent: 3,
      packetsDecoded: 1,
      bytes: 0,
      durationMs: 5,
      detail: "只收到 1/3 个数据包。",
    });
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("settings-button"));
    await user.click(screen.getByTestId("btn-loopback"));

    await waitFor(() => expect(screen.getByTestId("loopback-result")).toHaveTextContent("FAIL"));
  });
});
