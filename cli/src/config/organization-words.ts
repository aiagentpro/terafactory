// What each of an organization's minimums says (ADR-085, FR-SAAS-11): for a
// refusal on a project's Settings and the organization's page alike.

/** The minimums an organization sets for every project. */
export interface OrganizationMinimums {
  /** Every project is inspected: no project turns its inspector off. */
  readonly inspection?: boolean;
  /** Every check a project defines is required to certify. */
  readonly all_checks_required?: boolean;
  /** A person merges every change: the factory never does. */
  readonly merge_by_person?: boolean;
  /** Packs every project pins: a project fills in each one's settings, and cannot remove it. */
  readonly packs?: readonly string[];
}

/** The minimums that are a yes or no. */
export type SwitchMinimum = Exclude<keyof OrganizationMinimums, "packs">;

/** A required pack as the minimums say it. */
export const packMinimumWords = (id: string): string => `every project uses the ${id} pack`;

export const MINIMUM_WORDS: Readonly<Record<SwitchMinimum, string>> = {
  inspection: "every project is inspected",
  all_checks_required: "every check a project defines is required",
  merge_by_person: "a person merges every change",
};
