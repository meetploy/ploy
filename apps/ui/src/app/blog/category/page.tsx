import { permanentRedirect } from "next/navigation";

// There is no category overview: the bare path used to render an empty 200
// page (a soft 404 to Google). Send it to the blog index instead.
export default function Page() {
	permanentRedirect("/blog");
}
