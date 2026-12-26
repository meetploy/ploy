/**
 * What a mocked `db` needs for updates that are joined into one statement
 * (`settleExecutions`): it answers with the rows of the first one.
 */
export const joinedStatements = {
	$with: () => ({ as: (statement: unknown) => statement }),
	with: (first: unknown) => ({ select: () => ({ from: () => first }) }),
};

/** The second one is not looked at. */
export const joinedUpdate = {
	from: () => ({ where: () => ({ returning: () => undefined }) }),
};
