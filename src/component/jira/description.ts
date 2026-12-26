import { Option, Predicate, Record as Rec, Schema } from "effect";

/** A node of Atlassian's document format, which Jira keeps descriptions in. */
export interface DocumentNode {
  readonly type: string;
  readonly text: Option.Option<string>;
  readonly attrs: Option.Option<Readonly<Record<string, unknown>>>;
  readonly content: Option.Option<ReadonlyArray<DocumentNode>>;
}

export const DocumentNode: Schema.Codec<DocumentNode, unknown> = Schema.Struct({
  type: Schema.String,
  text: Schema.OptionFromOptionalKey(Schema.String),
  attrs: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  content: Schema.OptionFromOptionalKey(Schema.Array(Schema.suspend((): Schema.Codec<DocumentNode, unknown> => DocumentNode))),
});

/** Nodes whose children run on in one line. */
const ONE_LINE: ReadonlySet<string> = new Set(["paragraph", "heading", "codeBlock", "caption", "taskItem", "decisionItem"]);

const attribute = (node: DocumentNode, name: string): string =>
  Option.getOrElse(Option.filter(Option.flatMap(node.attrs, Rec.get(name)), Predicate.isString), () => "");

const dateOf = (timestamp: string): string => (/^\d{1,15}$/.test(timestamp) ? new Date(Number(timestamp)).toISOString().slice(0, 10) : "");

/** What a person reads of a node, without its formatting. */
export const textOf = (node: DocumentNode): string => {
  const parts = () => Option.getOrElse(node.content, () => []).map(textOf);
  switch (node.type) {
    case "text":
      return Option.getOrElse(node.text, () => "");
    case "hardBreak":
      return "\n";
    case "mention":
    case "status":
      return attribute(node, "text");
    case "emoji":
      return attribute(node, "text") || attribute(node, "shortName");
    case "date":
      return dateOf(attribute(node, "timestamp"));
    case "inlineCard":
    case "blockCard":
    case "embedCard":
      return attribute(node, "url");
    case "media":
    case "mediaInline":
      return attribute(node, "alt");
    case "bulletList":
      return parts()
        .map((part) => `- ${part}`)
        .join("\n");
    case "orderedList":
      return parts()
        .map((part, index) => `${index + 1}. ${part}`)
        .join("\n");
    case "tableRow":
      return parts().join(" | ");
    default:
      return ONE_LINE.has(node.type)
        ? parts().join("")
        : parts()
            .filter((part) => part !== "")
            .join("\n");
  }
};
