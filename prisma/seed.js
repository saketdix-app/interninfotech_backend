// Seeds courses from interninfotech.com, one demo account per role, a batch and sample leads.
// Demo password for every seeded account: SEED_PASSWORD in .env (required). Change before going live.
import bcrypt from 'bcryptjs';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const PASSWORD = process.env.SEED_PASSWORD;
if (!PASSWORD) {
  console.error('Set SEED_PASSWORD in .env before seeding (the password for every demo account).');
  process.exit(1);
}

const courses = [
  {
    title: 'Certified System Engineer', slug: 'certified-system-engineer', durationMonths: 8, fee: 60000, highlight: '100% Job Guarantee', sortOrder: 1,
    tagline: 'Hardware, Networking, CCNA, Windows Server, Ubuntu & AWS Cloud',
    description: 'Become a job-ready system engineer, desktop support engineer or IT support executive. Covers computer hardware, networking (LAN/WAN), Windows OS and Windows Server administration, CCNA routing and switching, Ubuntu Linux and AWS Cloud (EC2, S3, VPC, IAM), plus AI prompt engineering.',
    tools: ['Computer Hardware', 'Networking', 'Windows OS', 'Windows Server', 'CCNA', 'Ubuntu', 'AWS Cloud', 'AI Prompt Engineering'],
  },
  {
    title: 'Full Stack Developer', slug: 'full-stack-developer', durationMonths: 6, fee: 55000, highlight: 'Job + Internship Support', sortOrder: 2,
    tagline: 'MERN + Python: Backend, Frontend & Deployment',
    description: 'Build complete web applications with MongoDB, Express.js, React and Node.js, plus Python with Django and FastAPI. Front-end with JavaScript, HTML, CSS and Tailwind CSS, then deploy with GitHub, Docker and AWS.',
    tools: ['Express.js', 'Node.js', 'Python', 'Django', 'FastAPI', 'MongoDB', 'React', 'JavaScript', 'Tailwind CSS', 'GitHub', 'Docker', 'AWS'],
  },
  {
    title: 'DevOps Engineer', slug: 'devops-engineer', durationMonths: 6, fee: 55000, highlight: '100% Job Guarantee', sortOrder: 3,
    tagline: 'AWS, Azure, Docker, Kubernetes, CI/CD & IaC',
    description: 'Ubuntu Linux, AWS and Azure, Docker, Kubernetes and Helm, CI/CD with Jenkins and Git, infrastructure as code with Terraform and Ansible, and monitoring with Prometheus, Grafana and the ELK stack.',
    tools: ['Ubuntu', 'AWS', 'Azure', 'Docker', 'Kubernetes', 'Jenkins', 'Git', 'Terraform', 'Ansible', 'Prometheus', 'Grafana', 'Helm'],
  },
  {
    title: 'AI / ML & Data Science', slug: 'ai-ml-data-science', durationMonths: 6, fee: 55000, highlight: 'Real-World AI Projects', sortOrder: 4,
    tagline: 'Data, Machine Learning, Deep Learning & Gen AI',
    description: 'Python, NumPy, Pandas, Matplotlib, Jupyter and SQL; models with Scikit-learn, TensorFlow, PyTorch and Keras; computer vision with OpenCV; and Generative AI apps with Hugging Face and LangChain.',
    tools: ['Python', 'NumPy', 'Pandas', 'Scikit-learn', 'TensorFlow', 'PyTorch', 'OpenCV', 'Hugging Face', 'LangChain', 'Streamlit'],
  },
  {
    title: 'Cybersecurity', slug: 'cybersecurity', durationMonths: 6, fee: 55000, highlight: 'Ethical Hacking Labs', sortOrder: 5,
    tagline: 'Network Security, Ethical Hacking & SOC',
    description: 'Hands-on labs with Linux and Kali Linux, Wireshark, Nmap, Metasploit, Burp Suite, OWASP Top 10, Snort IDS, Splunk SIEM, pfSense and Fortinet firewalls, plus practice on TryHackMe and Hack The Box.',
    tools: ['Kali Linux', 'Wireshark', 'Nmap', 'Metasploit', 'Burp Suite', 'OWASP', 'Snort', 'Splunk', 'pfSense', 'Fortinet'],
  },
  {
    title: 'Python Programming', slug: 'python-programming', durationMonths: 2, fee: 15000, highlight: 'Short-term', sortOrder: 6,
    tagline: 'Core Python to automation and APIs',
    description: 'A short course covering Python fundamentals, OOP, file handling, automation scripts and building REST APIs with FastAPI.',
    tools: ['Python', 'FastAPI', 'Git'],
  },
  {
    title: 'Customized Corporate / College Program', slug: 'custom-training', durationMonths: null, fee: null, highlight: 'Tailored to you', sortOrder: 7, isCustom: true,
    tagline: 'Training designed around your team or students',
    description: 'We design custom programs for companies upskilling their staff and colleges preparing students for placements: cloud, DevOps, Python, full stack, cybersecurity and more, delivered on-site or at our Indore centre.',
    tools: ['On-site or classroom', 'Custom syllabus', 'Certification'],
  },
];

const staff = [
  ['Admin', 'admin@interninfotech.com', 'ADMIN'],
  ['Faculty Demo', 'faculty@interninfotech.com', 'FACULTY'],
  ['Tele Caller One', 'telecaller1@interninfotech.com', 'TELECALLER'],
  ['Tele Caller Two', 'telecaller2@interninfotech.com', 'TELECALLER'],
  ['Counsellor Demo', 'counsellor@interninfotech.com', 'COUNSELLOR'],
  ['Accounts Demo', 'accounts@interninfotech.com', 'ACCOUNTS'],
  ['Sales Demo', 'sales@interninfotech.com', 'SALES'],
  ['Marketing Demo', 'marketing@interninfotech.com', 'MARKETING'],
  ['Placement Officer Demo', 'tpo@interninfotech.com', 'TPO'],
];

async function main() {
  const hash = await bcrypt.hash(PASSWORD, 10);
  for (const c of courses) await prisma.course.upsert({ where: { slug: c.slug }, create: c, update: c });

  const users = {};
  for (const [name, email, role] of staff) {
    users[email] = await prisma.user.upsert({ where: { email }, create: { name, email, role, status: 'ACTIVE', passwordHash: hash, phone: '9826064440' }, update: {} });
  }
  const student = await prisma.user.upsert({
    where: { email: 'student@interninfotech.com' },
    create: {
      name: 'Student Demo', email: 'student@interninfotech.com', role: 'STUDENT', status: 'ACTIVE', passwordHash: hash, phone: '9000000001',
      studentProfile: { create: { whatsappNumber: '9000000001', whatsappOptIn: true, parentName: 'Parent Demo', parentPhone: '9000000002' } },
    },
    update: {},
  });

  const cse = await prisma.course.findUnique({ where: { slug: 'certified-system-engineer' } });
  let batch = await prisma.batch.findFirst({ where: { name: 'CSE Morning - Jan 2027' } });
  if (!batch) {
    batch = await prisma.batch.create({
      data: { name: 'CSE Morning - Jan 2027', courseId: cse.id, facultyId: users['faculty@interninfotech.com'].id, startDate: new Date('2027-01-05'), timing: 'Mon-Fri 10:00-12:00' },
    });
  }
  await prisma.batchStudent.createMany({ data: [{ batchId: batch.id, studentId: student.id }], skipDuplicates: true });
  if (!(await prisma.enrollment.findFirst({ where: { studentId: student.id } }))) {
    await prisma.enrollment.create({ data: { studentId: student.id, courseId: cse.id, batchId: batch.id, totalFee: 60000, discount: 5000, createdById: users['counsellor@interninfotech.com'].id } });
  }
  if (!(await prisma.content.findFirst({ where: { title: 'Welcome to the System Engineer program' } }))) {
    await prisma.content.create({
      data: {
        title: 'Welcome to the System Engineer program', type: 'NOTE', uploadedById: users['faculty@interninfotech.com'].id,
        body: 'Welcome! Classes start on 5 January. Please bring a notebook and install VirtualBox on your laptop before the first session.',
        batches: { create: [{ batchId: batch.id }] },
      },
    });
  }

  if ((await prisma.lead.count()) === 0) {
    const tc = [users['telecaller1@interninfotech.com'].id, users['telecaller2@interninfotech.com'].id];
    const leads = [
      { name: 'Rahul Sharma', phone: '9876500001', email: 'rahul@example.com', source: 'META', courseInterest: 'AWS Cloud', status: 'NEW' },
      { name: 'Priya Verma', phone: '9876500002', source: 'WHATSAPP', courseInterest: 'Full Stack', status: 'CONTACTED' },
      { name: 'Amit Patel', phone: '9876500003', email: 'amit@example.com', source: 'LINKEDIN', enquiryType: 'COMPANY', organization: 'TechSoft Pvt Ltd', teamSize: 25, courseInterest: 'DevOps corporate training', status: 'FOLLOW_UP' },
      { name: 'Dr. Neha Joshi', phone: '9876500004', email: 'tpo@college.example.com', source: 'WEBSITE', enquiryType: 'COLLEGE', organization: 'Indore Institute of Engineering', courseInterest: 'Python & Cloud bootcamp', status: 'NEW' },
    ];
    for (const [i, l] of leads.entries()) {
      const lead = await prisma.lead.create({ data: { ...l, telecallerId: tc[i % 2] } });
      await prisma.leadActivity.create({ data: { leadId: lead.id, action: `Lead created from ${l.source}`, toStatus: l.status } });
    }
  }
  console.log(`Seed complete. All demo accounts use the password: ${PASSWORD}`);
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
