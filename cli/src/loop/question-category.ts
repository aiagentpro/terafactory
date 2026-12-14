// Why the builder stopped for a person (ADR-093): the plain title of
// each question category, as the vocabulary's descriptions state them
// (factory/schema/contracts/vocabulary.schema.yaml question_category). The
// floor, the board card and the tracker comment all say these words.

import type { QuestionCategory } from "../types/generated/vocabulary.ts";

export const QUESTION_CATEGORY_TITLES: Readonly<Record<QuestionCategory, string>> = {
  requirement_unclear: "The ticket can be read in ways that build different things",
  requirements_conflict: "Two requirements contradict each other",
  decision_needed: "A product or design choice only the owner can make",
  information_missing: "Something the ticket depends on is not anywhere the agent can read",
  access_needed: "The work needs access the project does not give",
};

export const QUESTION_CATEGORIES = Object.keys(QUESTION_CATEGORY_TITLES) as readonly QuestionCategory[];

/** The category's title; an unknown one (an event from a later vocabulary) reads as its own name. */
export function questionCategoryTitle(category: string): string {
  return (QUESTION_CATEGORY_TITLES as Readonly<Record<string, string>>)[category] ?? category.replace(/_/g, " ");
}
