import sharp from "sharp";

// 본문 원격 이미지(velog CDN 등)에 원본 width/height를 붙여, 로드 전에도 브라우저가 자리를 잡게 한다.
// image.domains로 Astro 최적화를 태우면 움직이는 GIF 변환에서 빌드가 깨져서, 크기만 읽고 src는 그대로 둔다.
// ponytail: 빌드마다 원본을 받아 크기를 읽는다. 이미지가 많아져 빌드가 느려지면 URL→크기 캐시 파일을 둔다.
const cache = new Map();

async function getSize(src) {
	if (!cache.has(src)) {
		cache.set(
			src,
			fetch(src, { signal: AbortSignal.timeout(15000) })
				.then((res) => {
					if (!res.ok) throw new Error(`HTTP ${res.status}`);
					return res.arrayBuffer();
				})
				.then((buf) => sharp(Buffer.from(buf)).metadata())
				// 움직이는 GIF는 height가 전체 프레임 합이라 한 프레임 높이(pageHeight)를 쓴다
				.then(({ width, height, pageHeight }) => ({ width, height: pageHeight ?? height }))
				.catch((err) => {
					console.warn(`[rehype-image-size] ${src}: ${err.message}`);
					return null;
				}),
		);
	}
	return cache.get(src);
}

function collectImages(node, out) {
	if (node.type === "element" && node.tagName === "img") out.push(node);
	for (const child of node.children ?? []) collectImages(child, out);
	return out;
}

export function rehypeImageSize() {
	return async (tree) => {
		const images = collectImages(tree, []).filter(
			({ properties: p }) => /^https?:\/\//.test(String(p.src)) && !p.width && !p.height,
		);
		await Promise.all(
			images.map(async (img) => {
				const size = await getSize(String(img.properties.src));
				if (size?.width && size?.height) {
					img.properties.width = size.width;
					img.properties.height = size.height;
				}
			}),
		);
	};
}
