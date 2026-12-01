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

describe("SonicDrop 2.0 2-tab shell", () => {
  it("renders title, switches between receive/send tabs and acoustic/optical modes", async () => {
    const user = userEvent.setup();
    render(<App />);

    expect(screen.getByTestId("app-title")).toHaveTextContent("声传 SonicDrop");
    expect(await screen.findByTestId("btn-listen")).toBeInTheDocument();
    expect(screen.getByTestId("ultrasonic-spectrum")).toBeInTheDocument();
    expect(screen.getByTestId("history-list")).toHaveTextContent("暂无传输记录");

    // Switch Receive to Optical Scan mode
    await user.click(screen.getByTestId("receive-mode-optical"));
    expect(await screen.findByTestId("camera-video")).toBeInTheDocument();
    expect(screen.getByTestId("light-progress")).toBeInTheDocument();

    // Switch to Send tab
    await user.click(screen.getByTestId("tab-send"));
    expect(await screen.findByTestId("send-textarea")).toBeInTheDocument();
    expect(screen.getByTestId("channel-auto")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByTestId("btn-send")).toBeInTheDocument();

    // Switch Send channel to Optical and verify QR canvas + density select
    await user.click(screen.getByTestId("channel-optical"));
    expect(await screen.findByTestId("qr-canvas")).toBeInTheDocument();
    expect(screen.getByTestId("optical-density-select")).toBeInTheDocument();
    expect(engineMock.renderQrPlaceholder).toHaveBeenCalled();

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
    await user.click(screen.getByTestId("channel-auto"));

    await waitFor(() => expect(useAppStore.getState().tab).toBe("send"));
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
