A story is one behaviour a user can see. Split a capability so each story
delivers something on its own, however small.

- **Slice through, never across.** A story touches whatever it needs, from
  storage to screen. "Build the leads table" and "Add the leads API" are
  layers; "A salesperson adds a lead and sees it in the list" is a story.
- **Workflow steps.** A capability that is a sequence (add, review,
  approve, notify) splits at its steps, the first usable step first.
- **Rules and variations.** The simple rule first, then each rule or data
  variation that adds behaviour ("a discount for schools", "prices in
  three currencies") as its own story.
- **The path that works, then what goes wrong.** When the error handling of
  a story would double it, the failing cases become their own story right
  after it; otherwise they are criteria of the same story.
- **Size.** A person reviews it in one sitting, and it fits one change:
  about one to three days of work. Bigger is split; a story that changes
  nothing a user sees is folded into the one that needs it.
- **Independent where it can be.** A story depends only on what it truly
  builds on (`depends_on`), so the Product Owner can reorder the rest.
- **Epics.** Two to six stories each, ordered as the product needs them.
  An epic of one story is a story of the nearest epic; an epic of more than
  eight is two capabilities.
