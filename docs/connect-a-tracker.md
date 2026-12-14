# Connect a tracker

terafactory reads tickets from your tracker, builds the ones sent to it in the status you choose, and writes progress back. Do this under **Connections** on the floor; the values and what each may do are in [credentials.md](credentials.md). Test it with **Test connection** before saving.

How a ticket is sent depends on the tracker: on Jira and Linear it is assigned to an account only the factory uses; on GitHub it carries the `terafactory` label. Either way, the floor's Backlog sends a ticket for you.

## Jira

1. Create a user for the factory, and give it on the project: Browse projects, Edit issues, Transition issues, Add comments, Assign issues. Use an account **only the factory uses**: every ticket assigned to it in the active status is built.
2. As that user, create an API token at <https://id.atlassian.com/manage-profile/security/api-tokens>.
3. On Connections choose **Jira** and type the site (`https://your-org.atlassian.net`), the account's email and the token, then press **Look up from Jira**. It finds the account, the projects it sees (choose one; the key is the short uppercase one, `KAN`, not the project's name), the statuses tickets wait in, and the one the factory moves them to.
4. **Save.**

## Linear

1. Use a member only the factory uses, who may read and update issues in the team: every issue assigned to it in an active state is built.
2. Create a personal API key at <https://linear.app/settings/api>.
3. On Connections choose **Linear**, type the key, and set the team key, the account the factory works as, and the backlog and active states.

## GitHub Issues

1. The work is done by your company's GitHub App, installed on the repository, which must hold the **Issues** permission. An App connected before this was asked for: on GitHub, Settings, Applications, Installed GitHub Apps, the App, Review request.
2. On Connections choose **GitHub**. No account is asked for: GitHub assigns issues only to people, so the factory marks the issues it takes with the `terafactory` label instead, created the first time the repository needs it.

## Which tickets are built

The line takes a ticket when it is sent to the factory and in an active status:

- **Jira and Linear:** assigned to the factory's account. If you work tickets yourself in the same project, keep them assigned to people.
- **GitHub:** labelled `terafactory`. Adding the label on GitHub sends an issue, as the Backlog does; removing it gives the issue back. Assigning an issue sends nothing, so people stay free to assign each other. A project that took issues by assignment before the label keeps the ones in flight: they are labelled for you.

The Backlog column lists the tickets not yet sent; dragging one onto Planned sends it and moves it.
