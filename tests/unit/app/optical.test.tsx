// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../../src/app/engine", async () => (await import("./engine-mock")).engineMock);

import App from "../../../src/app/App";
import { resetAcousticReceiveForTests } from "../../../src/app/receive-service";
import { useAppStore } from "../../../src/app/store";
import { engineMock, installClipboardMock, resetEngineMock } from "./engine-mock";

beforeEach(async () => {
  await resetAcousticReceiveForTests();
  resetEngineMock();
  installClipboardMock();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe("optical mode in 2-tab UI", () => {
  it("renders the QR canvas, density selector, and starts optical send", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("tab-send"));
    await user.click(screen.getByTestId("channel-optical"));

    expect(await screen.findByTestId("qr-canvas")).toBeInTheDocument();
    expect(screen.getByTestId("optical-density-select")).toHaveValue("balanced");
    expect(engineMock.renderQrPlaceholder).toHaveBeenCalled();

    await user.selectOptions(screen.getByTestId("optical-density-select"), "turbo");
    expect(screen.getByTestId("optical-density-select")).toHaveValue("turbo");

    await user.type(screen.getByTestId("send-textarea"), "optical transfer message");
    await user.click(screen.getByTestId("btn-send"));

    await waitFor(() => expect(engineMock.preparePayload).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(engineMock.startOpticalSend).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("btn-stop")).toBeInTheDocument();
    expect(screen.getByTestId("send-progress")).toBeInTheDocument();
  });

  it("runs optical loopback self-test from settings diagnostics", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("settings-button"));
    await user.click(screen.getByTestId("btn-optical-loopback"));

    await waitFor(() =>
      expect(screen.getByTestId("optical-loopback-result")).toHaveTextContent("PASS"),
    );
    expect(engineMock.runOpticalLoopback).toHaveBeenCalledTimes(1);
  });

  it("shows the camera viewfinder and starts optical scanning on receive tab", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId("receive-mode-optical"));

    const video = await screen.findByTestId("camera-video");
    expect(video).toBeInTheDocument();
    expect(screen.getByTestId("light-progress")).toBeInTheDocument();

    await user.click(screen.getByTestId("btn-light-listen"));
    await waitFor(() => expect(engineMock.startOpticalReceive).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId("btn-light-stop")).toBeInTheDocument();
  });
});
