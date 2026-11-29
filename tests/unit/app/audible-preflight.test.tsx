// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../../../src/app/engine", async () => (await import("./engine-mock")).engineMock);

import App from "../../../src/app/App";
import { useAppStore } from "../../../src/app/store";
import {
  engineMock,
  makeSoundController,
  resetEngineMock,
} from "./engine-mock";

beforeEach(() => {
  resetEngineMock();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

async function openSendWithText(user: ReturnType<typeof userEvent.setup>) {
  render(<App />);
  await user.click(screen.getByTestId("mode-send"));
  await user.type(await screen.findByTestId("send-textarea"), "hello");
  await user.click(screen.getByTestId("btn-send-text"));
}

describe("audible sender preflight", () => {
  it("does not start playback until the user confirms the tone", async () => {
    const user = userEvent.setup();
    await openSendWithText(user);

    const card = await screen.findByTestId("audible-check");
    expect(card).toBeInTheDocument();
    expect(engineMock.playAudibleCheck).toHaveBeenCalledTimes(1);
    expect(engineMock.startSoundSend).not.toHaveBeenCalled();
    expect(screen.queryByTestId("btn-stop")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("btn-audible-heard"));
    await waitFor(() => expect(engineMock.startSoundSend).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().audibleCheck.status).toBe("passed");
    expect(screen.queryByTestId("audible-check")).not.toBeInTheDocument();
  });

  it("blocks after 没听到 and lets the user retry or override", async () => {
    const user = userEvent.setup();
    await openSendWithText(user);

    await user.click(await screen.findByTestId("btn-audible-not-heard"));
    expect(useAppStore.getState().audibleCheck.status).toBe("failed");
    expect(engineMock.startSoundSend).not.toHaveBeenCalled();
    expect(screen.getByTestId("audible-guidance")).toHaveTextContent("媒体音量");
    expect(screen.getByTestId("btn-audible-override")).toBeInTheDocument();

    await user.click(screen.getByTestId("btn-audible-override"));
    await waitFor(() => expect(engineMock.startSoundSend).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().audibleCheck.status).toBe("overridden");
    expect(await screen.findByTestId("audible-warning")).toHaveTextContent("未确认");
  });

  it("reports a blocked autoplay instead of pretending to play", async () => {
    const user = userEvent.setup();
    engineMock.playAudibleCheck.mockResolvedValue({
      result: "blocked",
      reason: "浏览器拦截了播放。",
    });
    await openSendWithText(user);

    expect(await screen.findByTestId("audible-check-state")).toHaveTextContent("拦截");
    expect(engineMock.startSoundSend).not.toHaveBeenCalled();
    expect(screen.getByTestId("btn-audible-override")).toBeInTheDocument();
  });

  it("never claims 播放中 when startSoundSend fails synchronously", async () => {
    const user = userEvent.setup();
    useAppStore.setState({ audibleCheck: { status: "passed", tone: "completed", reason: null } });
    engineMock.startSoundSend.mockImplementation((_prepared, handlers) => {
      handlers?.onError?.("当前浏览器不支持 WebAudio");
      return makeSoundController();
    });
    await openSendWithText(user);

    await waitFor(() =>
      expect(screen.getAllByText("当前浏览器不支持 WebAudio").length).toBeGreaterThan(0),
    );
    expect(screen.getByTestId("send-status")).not.toHaveTextContent("播放中");
    expect(await screen.findByTestId("btn-stop")).toBeDisabled();
  });
});
