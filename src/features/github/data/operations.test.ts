import { afterEach, expect, it, vi } from "vitest";
import * as api from "../api/requests";
import type { GHPullRequestShort } from "../api/types";
import { createPullRequest } from "./operations";
import { useGhRepository, type GHConnection } from "./repository";

vi.mock("../api/requests");

const connectTo = (id: string) =>
  useGhRepository.setState({ connection: { repository: { id } } as Partial<GHConnection> as GHConnection });

afterEach(() => {
  useGhRepository.setState({ connection: null });
  vi.resetAllMocks();
});

it.each([
  ["sets the labels of a new pull request", "A", 1],
  ["sets no labels once another repository is connected", "B", 0],
])("%s", async (_, connected, calls) => {
  connectTo("A");
  vi.mocked(api.createPullRequest).mockImplementation(async () => {
    connectTo(connected);
    return { number: 7 } as GHPullRequestShort;
  });
  await createPullRequest({ base: "main", head: "feature", title: "", body: "", draft: false, labels: ["bug"] });
  expect(api.replaceLabels).toHaveBeenCalledTimes(calls);
});
