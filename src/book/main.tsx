import { createRoot } from 'react-dom/client';
import { Book } from './Book';
import { assetUrl } from '../utils/assetUrl';
import './book.css';
import './chapters.css';
import './strip.css';
import './story.css';

document.documentElement.style.setProperty('--book-paper-url', `url("${assetUrl('book/paper.webp')}")`);

createRoot(document.getElementById('root')!).render(<Book />);
