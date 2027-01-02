import { describe, expect, it } from "vitest";
import type { SwarmMember, SwarmPost } from "@/bindings";
import { filterPosts, mentionGraph } from "./swarmBoard";

const member = (name: string, briefSeq: number): SwarmMember => ({ name, task: name, provider: "codex", briefSeq });
const roster = [member("coordinator", 0), { ...member("review-2", 2), removed: true }, member("review-3", 3)];
const post = (seq: number, author: string, mentions: string[], text: string): SwarmPost => ({
  seq,
  author,
  mentions,
  text,
  timeMs: seq,
});
const posts = [
  post(1, "coordinator", ["all"], "Starting"),
  post(2, "coordinator", ["review-2", "review"], "Check the parser"),
  post(3, "coordinator", ["review-3"], "Check the lexer"),
  post(4, "review-2", ["coordinator"], "Parser verified"),
  post(5, "openidea", [], "review-2 was removed from the swarm."),
  post(6, "coordinator", ["all"], "Final review"),
];

describe("swarm board", () => {
  it("combines search, sender and recipient and resolves group and broadcast membership at the post", () => {
    expect(filterPosts(posts, "", "coordinator", roster[1]).map((p) => p.seq)).toEqual([2]);
    expect(filterPosts(posts, "LEXER", "coordinator", roster[2]).map((p) => p.seq)).toEqual([3]);
    expect(filterPosts(posts, "#6", "", roster[2]).map((p) => p.seq)).toEqual([6]);
  });

  it("replays only the selected history and counts one edge per post", () => {
    expect(mentionGraph(roster, posts, 2, true).edges).toEqual([{ from: "coordinator", to: "review-2", count: 1 }]);
    const graph = mentionGraph(roster, posts, posts.length, true);
    expect(graph.edges).toContainEqual({ from: "coordinator", to: "review-3", count: 2 });
    expect(graph.edges).toContainEqual({ from: "coordinator", to: "review-2", count: 1 });
    expect(mentionGraph(roster, posts, posts.length, false).edges).toContainEqual({
      from: "coordinator",
      to: "@all",
      count: 2,
    });
  });

  it("uses structured removedSeq directly even without a matching system departure post", () => {
    const structuredRoster = [member("coordinator", 0), { ...member("review-2", 2), removed: true, removedSeq: 4 }];
    const noSystemPosts = [
      post(1, "coordinator", ["all"], "Starting"),
      post(2, "coordinator", ["review-2"], "Check"),
      post(3, "coordinator", ["all"], "Midway"),
      post(5, "coordinator", ["all"], "After removal"),
    ];
    expect(filterPosts(noSystemPosts, "", "", structuredRoster[1]).map((p) => p.seq)).toEqual([2, 3]);
  });
});
