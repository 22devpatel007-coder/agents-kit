export default function Post({ html, cover }) {
  return (
    <article>
      <img src={cover} />
      <div dangerouslySetInnerHTML={{ __html: html }} />
    </article>
  );
}
