import { memo } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { shortId } from '../format';
import { navigate } from '../router';
import { Icon } from './Icon';

// Renders canonical Markdown (layer 2). Raw HTML is never rendered, links open in a new tab
// without a referrer, and inline citations [rec_…] become chips that open the cited record.

const CITATION = /\[(rec_[0-9a-z]{26})\]/g;

function urlTransform(url: string): string {
  return url.startsWith('tb:rec_') ? url : defaultUrlTransform(url);
}

export const Markdown = memo(function Markdown({ text, titles }: { text: string; titles?: Map<string, string> }) {
  const components: Components = {
    a({ href, children }) {
      if (href?.startsWith('tb:rec_')) {
        const id = href.slice(3);
        const title = titles?.get(id);
        return (
          <button
            type="button"
            className="cite"
            title={title ? `${title} (${id})` : id}
            onClick={() => navigate(`/library?r=${encodeURIComponent(id)}`)}
          >
            <Icon name="link" size={11} />
            {title ? (title.length > 42 ? `${title.slice(0, 40)}…` : title) : shortId(id)}
          </button>
        );
      }
      return (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      );
    },
    img({ alt }) {
      // Remote images would leak that a record was opened; show the alt text instead.
      return <span className="img-alt">[image{alt ? `: ${alt}` : ''}]</span>;
    },
  };
  return (
    <div className="prose">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={urlTransform} skipHtml>
        {text.replace(CITATION, '[$1](tb:$1)')}
      </ReactMarkdown>
    </div>
  );
});
