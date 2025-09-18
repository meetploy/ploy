import { notFound } from "next/navigation";
import { MDXRemote } from "next-mdx-remote/rsc";
import { db, repository, mdxFile, user } from "@doku/db";
import { eq, and } from "drizzle-orm";

interface DocsPageProps {
	params: {
		username: string;
		repository: string;
		path: string[];
	};
}

async function getDocumentationFile(
	username: string,
	repositoryName: string,
	filePath: string
) {
	const fullPath = filePath || "README.mdx";

	const result = await db().query.repository.findFirst({
		where: and(
			eq(repository.name, repositoryName),
			eq(repository.status, "active")
		),
		with: {
			user: true,
			mdxFiles: {
				where: eq(mdxFile.path, fullPath),
			},
		},
	});

	if (!result || result.user.githubUsername !== username) {
		return null;
	}

	const file = result.mdxFiles[0];
	if (!file) {
		return null;
	}

	return {
		repository: result,
		file,
	};
}

async function getRepositoryFiles(username: string, repositoryName: string) {
	const result = await db().query.repository.findFirst({
		where: and(
			eq(repository.name, repositoryName),
			eq(repository.status, "active")
		),
		with: {
			user: true,
			mdxFiles: true,
		},
	});

	if (!result || result.user.githubUsername !== username) {
		return null;
	}

	return result;
}

export default async function DocsPage({ params }: DocsPageProps) {
	const filePath = params.path?.join("/") || "README.mdx";

	const documentationData = await getDocumentationFile(
		params.username,
		params.repository,
		filePath
	);

	if (!documentationData) {
		notFound();
	}

	const repositoryData = await getRepositoryFiles(params.username, params.repository);

	const { repository: repo, file } = documentationData;

	return (
		<div className="min-h-screen bg-gray-50">
			{/* Header */}
			<header className="border-b bg-white shadow-sm">
				<div className="mx-auto max-w-6xl px-6 py-4">
					<div className="flex items-center justify-between">
						<div className="flex items-center space-x-4">
							<h1 className="text-xl font-bold text-gray-900">
								{repo.name}
							</h1>
							<span className="text-sm text-gray-500">
								by {repo.user.githubUsername}
							</span>
						</div>

						<div className="flex items-center space-x-4">
							<a
								href={`https://github.com/${repo.fullName}`}
								target="_blank"
								rel="noopener noreferrer"
								className="inline-flex items-center rounded-md border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
							>
								<svg className="mr-2 h-4 w-4" fill="currentColor" viewBox="0 0 20 20">
									<path fillRule="evenodd" d="M10 0C4.477 0 0 4.484 0 10.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0110 4.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.203 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.942.359.31.678.921.678 1.856 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0020 10.017C20 4.484 15.522 0 10 0z" clipRule="evenodd" />
								</svg>
								View on GitHub
							</a>
						</div>
					</div>
				</div>
			</header>

			<div className="mx-auto max-w-6xl px-6 py-8">
				<div className="flex gap-8">
					{/* Sidebar */}
					<aside className="w-64 flex-shrink-0">
						<nav className="space-y-2">
							<h3 className="text-sm font-semibold text-gray-900">Documentation</h3>
							{repositoryData?.mdxFiles.map((mdxFile) => (
								<a
									key={mdxFile.id}
									href={`/docs/${params.username}/${params.repository}/${mdxFile.path}`}
									className={`block rounded-md px-3 py-2 text-sm transition-colors ${
										mdxFile.path === filePath
											? "bg-blue-50 text-blue-700"
											: "text-gray-600 hover:bg-gray-100 hover:text-gray-900"
									}`}
								>
									{mdxFile.title || mdxFile.path.replace(/\.mdx$/, "")}
								</a>
							))}
						</nav>
					</aside>

					{/* Main content */}
					<main className="flex-1 min-w-0">
						<div className="bg-white rounded-lg border p-8">
							<article className="prose prose-gray max-w-none">
								<MDXRemote source={file.content} />
							</article>
						</div>
					</main>
				</div>
			</div>
		</div>
	);
}

export async function generateMetadata({ params }: DocsPageProps) {
	const filePath = params.path?.join("/") || "README.mdx";

	const documentationData = await getDocumentationFile(
		params.username,
		params.repository,
		filePath
	);

	if (!documentationData) {
		return {
			title: "Documentation not found",
		};
	}

	const { repository: repo, file } = documentationData;

	return {
		title: `${file.title || file.path} - ${repo.name}`,
		description: repo.description || `Documentation for ${repo.name}`,
	};
}