/** A failure worth showing to the user as it is: a bad password, an unreachable host, a query error. */
export class DashboardsError extends Error {}

/** Dashboards answered 404 where that means the thing asked for does not exist. */
export class NotFoundError extends DashboardsError {}
