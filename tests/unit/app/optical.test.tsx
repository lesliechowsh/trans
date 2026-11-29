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

describe("optical mode", () => {
  it("renders the QR canvas, fps selector and controls", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("mode-light"));

    expect(await screen.findByTestId("qr-canvas")).toBeInTheDocument();
    expect(screen.getByTestId("light-fps")).toHaveValue("6");
    expect(screen.getByTestId("light-textarea")).toBeInTheDocument();
    expect(screen.getByTestId("btn-light-start")).toBeInTheDocument();
    expect(screen.getByTestId("light-progress")).toBeInTheDocument();
    expect(screen.getByTestId("btn-light-loopback")).toBeInTheDocument();
    expect(screen.getByTestId("light-loopback-result")).toHaveTextContent("尚未运行");
    expect(engineMock.renderQrPlaceholder).toHaveBeenCalled();
  });

  it("starts a light send and reports the light loopback result", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("mode-light"));
    await user.selectOptions(screen.getByTestId("light-fps"), "12");
    expect(screen.getByTestId("light-fps")).toHaveValue("12");

    await user.type(screen.getByTestId("light-textarea"), "light message");
    await user.click(screen.getByTestId("btn-light-start"));

    await waitFor(() =>
      expect(engineMock.prepareText).toHaveBeenCalledWith("light message", { transport: "light" }),
    );
    await waitFor(() => expect(engineMock.startLightSend).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("btn-light-stop")).toBeInTheDocument();

    await user.click(screen.getByTestId("btn-light-loopback"));
    await waitFor(() =>
      expect(screen.getByTestId("light-loopback-result")).toHaveTextContent("PASS"),
    );
    expect(engineMock.runLightLoopback).toHaveBeenCalled();
  });

  it("shows the camera preview and starts the QR scanner", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("mode-light"));
    await user.click(screen.getByTestId("light-receive"));

    const video = await screen.findByTestId("camera-video");
    expect(video).toBeInTheDocument();
    expect(screen.getByTestId("light-last-scan")).toHaveTextContent("尚未扫描");

    await user.click(screen.getByTestId("btn-light-listen"));
    await waitFor(() => expect(engineMock.startLightReceive).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("btn-light-stop")).toBeInTheDocument();
  });
});
