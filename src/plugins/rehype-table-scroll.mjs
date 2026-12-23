import { visit } from "unist-util-visit";

// 본문 표를 div로 감싼다. 글 카드가 overflow-hidden이라 모바일에서 넓은 표가 잘리고 좌우 스크롤도 안 되던 문제.
export function rehypeTableScroll() {
	return (tree) => {
		visit(tree, "element", (node, index, parent) => {
			if (node.tagName !== "table" || !parent || index === undefined) return;
			parent.children[index] = {
				type: "element",
				tagName: "div",
				properties: { className: ["table-scroll"] },
				children: [node],
			};
		});
	};
}
