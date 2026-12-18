// Render the custom JSON-schema field widgets and drive them through their
// own controls. The other specs call their methods directly; these tests
// check what a user gets: the controls that render for each data shape, the
// form data each control writes, and the add/remove buttons.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import {
  BCol,
  BFormCheckbox,
  BFormInput,
  BFormInvalidFeedback,
  BFormSelect,
  BRow,
} from 'bootstrap-vue-3'
import generatedSchema from '../../../generated/scenario.json'
import { serviceGlobals, setupTestServices } from '../helpers/services'
import { useScenarioStore } from '../../../src/stores/scenario'
import VUART from '../../../src/features/configuration/editor/fields/VUART.vue'
import IVSHMEM from '../../../src/features/configuration/editor/fields/IVSHMEM_REGION.vue'
import GPU from '../../../src/features/configuration/editor/fields/GPU.vue'
import Console from '../../../src/features/configuration/editor/fields/Console.vue'
import CpuAffinity from '../../../src/features/configuration/editor/fields/cpu_affinity.vue'
import Input from '../../../src/features/configuration/editor/fields/Input.vue'
import Network from '../../../src/features/configuration/editor/fields/Network.vue'

// The board-dependent enums are resolved when a Board loads; give the two
// that these widgets read concrete values, as a loaded Board does.
function boardSchema() {
  const schema = structuredClone(generatedSchema)
  schema.definitions.DisplayConfiguration.properties.monitor_id.enum = [0, 1]
  schema.definitions.VirtioInputConfiguration.properties.backend_device_file.enum = [
    'Device name: kbd, Device physical path: /dev/input/event0',
    'Device name: mouse, Device physical path: /dev/input/event1',
  ]
  return schema
}

// Renders both slots so the information icons and their texts render too.
const popover = { template: '<span class="popover"><slot name="trigger" /><slot /></span>' }

// Every mounted widget, so each test unmounts what it rendered before the next
// test replaces the store the widgets read.
const mounted = []

function mountField(component, value, { formData = {}, vmType } = {}) {
  const services = setupTestServices()
  const store = useScenarioStore()
  store.doc = {
    hv: {},
    vm: [
      { '@id': 0, name: 'VM0', load_order: 'POST_LAUNCHED_VM' },
      { '@id': 1, name: 'VM1', load_order: 'POST_LAUNCHED_VM' },
    ],
  }
  store.activeVmId = 0
  store.schemas = {
    PostLaunchedVM: {
      BasicConfigType: {
        definitions: {
          CPUAffinityConfiguration: {
            properties: { pcpu_id: { enum: [0, 1, 2, 3], enumNames: ['0', '1', '2', '3'] } },
          },
        },
      },
    },
  }
  const rootFormData = { name: 'VM0', ...formData, field: value }
  if (vmType) {
    rootFormData.vm_type = vmType
  }
  const wrapper = mount(component, {
    props: {
      schema: { title: 'Widget' },
      uiSchema: {},
      errorSchema: {},
      rootSchema: boardSchema(),
      rootFormData,
      curNodePath: 'field',
    },
    global: serviceGlobals(services, {
      components: { BRow, BCol, BFormCheckbox, BFormInput, BFormInvalidFeedback, BFormSelect },
      stubs: { 'n-popover': popover },
    }),
  })
  mounted.push(wrapper)
  return { wrapper, rootFormData }
}

// The remove/add controls of the item at `index` (outermost ToolSet per item).
const toolSet = (wrapper, itemSelector, index) =>
  wrapper.findAll(itemSelector)[index].findAll(':scope > .ToolSet > div')

afterEach(() => {
  mounted.splice(0).forEach((wrapper) => wrapper.unmount())
  vi.restoreAllMocks()
})

describe('VUART connections widget', () => {
  const connections = () => [
    {
      name: 'Connection_0',
      type: 'pci',
      endpoint: [
        { vm_name: 'VM0', io_port: '', vbdf: '00:10.0' },
        { vm_name: 'VM1', io_port: '', vbdf: '00:11.0' },
      ],
    },
    {
      name: 'Connection_1',
      type: 'legacy',
      endpoint: [
        { vm_name: 'VM0', io_port: '0x2F8', vbdf: '' },
        { vm_name: 'VM1', io_port: '0x3F8', vbdf: '' },
      ],
    },
  ]

  it('shows PCI and legacy endpoints and writes the edited values', async () => {
    const { wrapper, rootFormData } = mountField(VUART, connections())
    const inputs = wrapper.findAll('input')
    // PCI connection: two vBDF inputs; legacy connection: two I/O port inputs.
    expect(inputs.map((input) => input.attributes('placeholder'))).toHaveLength(4)
    await inputs[0].setValue('00:12.0')
    await inputs[1].setValue('00:13.0')
    await inputs[2].setValue('0x2E8')
    await inputs[3].setValue('0x3E8')
    expect(rootFormData.field[0].endpoint.map((ep) => ep.vbdf)).toEqual(['00:12.0', '00:13.0'])
    expect(rootFormData.field[1].endpoint.map((ep) => ep.io_port)).toEqual(['0x2E8', '0x3E8'])
  })

  it('clears an endpoint address when its VM changes', async () => {
    const { wrapper, rootFormData } = mountField(VUART, connections())
    const selects = wrapper.findAll('select')
    // Per connection: endpoint 0 VM, endpoint 1 VM, connection type.
    expect(selects).toHaveLength(6)
    await selects[0].setValue('VM1')
    await selects[1].setValue('VM0')
    await selects[3].setValue('VM1')
    await selects[4].setValue('VM0')
    await flushPromises()
    expect(rootFormData.field[0].endpoint[0]).toMatchObject({ vm_name: 'VM1', vbdf: '' })
    expect(rootFormData.field[0].endpoint[1]).toMatchObject({ vm_name: 'VM0', vbdf: '' })
    expect(rootFormData.field[1].endpoint[0]).toMatchObject({ vm_name: 'VM1', io_port: '' })
    expect(rootFormData.field[1].endpoint[1]).toMatchObject({ vm_name: 'VM0', io_port: '' })
  })

  it('switches the address inputs with the connection type', async () => {
    const { wrapper, rootFormData } = mountField(VUART, connections())
    await wrapper.findAll('select')[2].setValue('legacy')
    expect(rootFormData.field[0].type).toBe('legacy')
    expect(wrapper.findAll('input')).toHaveLength(4)
    await wrapper.findAll('select')[5].setValue('pci')
    expect(rootFormData.field[1].type).toBe('pci')
  })

  it('adds and removes connections and starts from an empty list', async () => {
    const { wrapper, rootFormData } = mountField(VUART, connections())
    await toolSet(wrapper, '.VUART_SETTING', 0)[1].trigger('click')
    expect(rootFormData.field).toHaveLength(3)
    expect(rootFormData.field[1]).toMatchObject({ type: 'pci', name: 'Connection_2' })
    await toolSet(wrapper, '.VUART_SETTING', 2)[0].trigger('click')
    expect(rootFormData.field.map((connection) => connection.name)).toEqual([
      'Connection_0',
      'Connection_2',
    ])

    const empty = mountField(VUART, undefined)
    await empty.wrapper.find('.ToolSet > div').trigger('click')
    expect(empty.rootFormData.field).toHaveLength(1)
  })
})

describe('IVSHMEM regions widget', () => {
  const regions = () => [
    {
      NAME: 'hv:/shm_region_0',
      PROVIDED_BY: 'Hypervisor',
      IVSHMEM_SIZE: '2',
      IVSHMEM_REGION_ID: '0',
      IVSHMEM_VMS: {
        IVSHMEM_VM: [
          { VM_NAME: 'VM0', VBDF: '00:08.0' },
          { VM_NAME: 'VM1', VBDF: '00:08.0' },
        ],
      },
    },
  ]

  it('writes the region and shared VM fields', async () => {
    const { wrapper, rootFormData } = mountField(IVSHMEM, regions())
    const region = rootFormData.field[0]
    const inputs = wrapper.findAll('input')
    // Name, region ID, and one vBDF per shared VM.
    expect(inputs).toHaveLength(4)
    await inputs[0].setValue('hv:/shm_region_1')
    await inputs[1].setValue('1')
    await inputs[2].setValue('00:09.0')
    await inputs[3].setValue('00:0a.0')
    const selects = wrapper.findAll('select')
    // Provided by, size, and one VM per shared VM.
    expect(selects).toHaveLength(4)
    await selects[0].setValue('Device Model')
    await selects[1].setValue('4')
    await selects[2].setValue('VM1')
    await selects[3].setValue('VM0')
    expect(region).toMatchObject({
      NAME: 'hv:/shm_region_1',
      IVSHMEM_REGION_ID: '1',
      PROVIDED_BY: 'Device Model',
    })
    expect(String(region.IVSHMEM_SIZE)).toBe('4')
    expect(region.IVSHMEM_VMS.IVSHMEM_VM).toEqual([
      { VM_NAME: 'VM1', VBDF: '00:09.0' },
      { VM_NAME: 'VM0', VBDF: '00:0a.0' },
    ])
  })

  it('keeps at least two shared VMs and adds or removes regions', async () => {
    const { wrapper, rootFormData } = mountField(IVSHMEM, regions())
    const sharedVms = () => rootFormData.field[0].IVSHMEM_VMS.IVSHMEM_VM
    const sharedVmTools = () => wrapper.findAll('.IVSH_REGION_CONTENT .ToolSet > div')
    await sharedVmTools()[0].trigger('click')
    expect(sharedVms()).toHaveLength(2)
    await sharedVmTools()[1].trigger('click')
    expect(sharedVms()).toHaveLength(3)
    await sharedVmTools()[0].trigger('click')
    expect(sharedVms()).toHaveLength(2)

    await toolSet(wrapper, '.IVSH_REGION', 0)[1].trigger('click')
    expect(rootFormData.field).toHaveLength(2)
    expect(rootFormData.field[1]).toMatchObject({ PROVIDED_BY: 'Hypervisor', IVSHMEM_SIZE: '2' })
    await toolSet(wrapper, '.IVSH_REGION', 1)[0].trigger('click')
    expect(rootFormData.field).toHaveLength(1)

    const empty = mountField(IVSHMEM, undefined)
    await empty.wrapper.find('.ToolSet > div').trigger('click')
    expect(empty.rootFormData.field).toHaveLength(1)
  })
})

describe('virtio GPU widget', () => {
  const windowGpu = () => [
    {
      display_type: 'Window',
      displays: {
        display: [{ window_resolutions: '1920x1080', horizontal_offset: '0', vertical_offset: '0' }],
      },
    },
  ]

  it('edits, adds and removes window displays', async () => {
    const { wrapper, rootFormData } = mountField(GPU, windowGpu())
    const display = () => rootFormData.field[0].displays.display
    await wrapper.findAll('select')[1].setValue('1366x768')
    const inputs = wrapper.findAll('input')
    await inputs[0].setValue('10')
    await inputs[1].setValue('20')
    expect(display()[0]).toEqual({
      window_resolutions: '1366x768',
      horizontal_offset: '10',
      vertical_offset: '20',
    })
    const displayTools = () => wrapper.findAll('.virtio_gpu_demo .ToolSet[style] > div')
    await displayTools()[1].trigger('click')
    expect(display()).toHaveLength(2)
    await displayTools()[0].trigger('click')
    expect(display()).toHaveLength(1)
  })

  it('switches to full-screen displays and picks a monitor', async () => {
    const { wrapper, rootFormData } = mountField(GPU, windowGpu())
    await wrapper.findAll('select')[0].setValue('Full screen')
    expect(rootFormData.field[0].display_type).toBe('Full screen')
    await flushPromises()
    const monitor = wrapper.findAll('select')[1]
    await monitor.setValue('1')
    expect(String(rootFormData.field[0].displays.display[0].monitor_id)).toBe('1')
    const displayTools = () => wrapper.findAll('.virtio_gpu_demo .ToolSet[style] > div')
    await displayTools()[1].trigger('click')
    expect(rootFormData.field[0].displays.display).toHaveLength(2)
    await displayTools()[0].trigger('click')
    expect(rootFormData.field[0].displays.display).toHaveLength(1)
  })

  it('numbers each full-screen display', async () => {
    const { wrapper } = mountField(GPU, windowGpu())
    await wrapper.findAll('select')[0].setValue('Full screen')
    await flushPromises()
    await wrapper.findAll('.virtio_gpu_demo .ToolSet[style] > div')[1].trigger('click')
    await flushPromises()

    const labels = wrapper
      .findAll('b')
      .map((label) => label.text())
      .filter((text) => text.startsWith('Display'))
    expect(labels).toEqual(['Display 1', 'Display 2'])
  })

  it('removes the GPU and adds one back', async () => {
    const { wrapper, rootFormData } = mountField(GPU, windowGpu())
    await wrapper.find('.virtio_gpu > .ToolSet > div > *').trigger('click')
    await flushPromises()
    expect(rootFormData.field ?? []).toHaveLength(0)
    await wrapper.find('.ToolSet > div').trigger('click')
    expect(rootFormData.field).toHaveLength(1)
  })
})

describe('virtio console widget', () => {
  const consoles = () => [
    { use_type: 'Virtio console', backend_type: 'file', output_file_path: '/tmp/out' },
    { use_type: 'Virtio serial port', backend_type: 'tty', tty_device_path: '/dev/pts/1' },
    { use_type: 'Virtio serial port', backend_type: 'sock server', sock_file_path: '/tmp/sock' },
  ]

  it('shows the path input of each backend and writes the edits', async () => {
    const { wrapper, rootFormData } = mountField(Console, consoles())
    const inputs = wrapper.findAll('input')
    expect(inputs).toHaveLength(3)
    await inputs[0].setValue('/tmp/out2')
    await inputs[1].setValue('/dev/pts/2')
    await inputs[2].setValue('/tmp/sock2')
    expect(rootFormData.field.map((c) => c.output_file_path ?? c.tty_device_path ?? c.sock_file_path))
      .toEqual(['/tmp/out2', '/dev/pts/2', '/tmp/sock2'])
    const selects = wrapper.findAll('select')
    await selects[0].setValue('Virtio serial port')
    await selects[1].setValue('pty')
    expect(rootFormData.field[0]).toMatchObject({ use_type: 'Virtio serial port', backend_type: 'pty' })
  })

  it('adds and removes consoles and starts from an empty list', async () => {
    const { wrapper, rootFormData } = mountField(Console, consoles())
    const tools = () => wrapper.findAll('.virtio_console > .ToolSet > div > *')
    await tools()[1].trigger('click')
    expect(rootFormData.field).toHaveLength(4)
    await tools()[0].trigger('click')
    expect(rootFormData.field).toHaveLength(3)

    const empty = mountField(Console, undefined)
    await empty.wrapper.find('.ToolSet > div').trigger('click')
    expect(empty.rootFormData.field).toHaveLength(1)
  })
})

describe('virtio input and network widgets', () => {
  it('edits, adds and removes input devices', async () => {
    const device = 'Device name: kbd, Device physical path: /dev/input/event0'
    const { wrapper, rootFormData } = mountField(Input, [{ backend_device_file: device, id: 'kbd0' }])
    await wrapper.find('select').setValue(
      'Device name: mouse, Device physical path: /dev/input/event1',
    )
    await wrapper.find('input').setValue('mouse0')
    expect(rootFormData.field[0]).toEqual({
      backend_device_file: 'Device name: mouse, Device physical path: /dev/input/event1',
      id: 'mouse0',
    })
    const tools = () => wrapper.findAll('.virtio_input > .ToolSet > div > *')
    await tools()[1].trigger('click')
    expect(rootFormData.field).toHaveLength(2)
    await tools()[0].trigger('click')
    expect(rootFormData.field).toHaveLength(1)

    const empty = mountField(Input, undefined)
    await empty.wrapper.find('.ToolSet > div').trigger('click')
    expect(empty.rootFormData.field).toHaveLength(1)
  })

  it('edits, adds and removes network devices', async () => {
    const { wrapper, rootFormData } = mountField(Network, [
      { virtio_framework: 'Kernel based (Virtual Host)', interface_name: 'tap0' },
    ])
    await wrapper.find('select').setValue('User space based (VBSU)')
    await wrapper.find('input').setValue('tap1')
    expect(rootFormData.field[0]).toEqual({
      virtio_framework: 'User space based (VBSU)',
      interface_name: 'tap1',
    })
    const tools = () => wrapper.findAll('.virtio_network > .ToolSet > div > *')
    await tools()[1].trigger('click')
    expect(rootFormData.field).toHaveLength(2)
    await tools()[0].trigger('click')
    expect(rootFormData.field).toHaveLength(1)

    const empty = mountField(Network, undefined)
    await empty.wrapper.find('.ToolSet > div').trigger('click')
    expect(empty.rootFormData.field).toHaveLength(1)
  })
})

describe('CPU affinity widget', () => {
  it('starts with one pCPU and writes pCPU and real-time choices', async () => {
    const { wrapper, rootFormData } = mountField(CpuAffinity, undefined, { vmType: 'RTVM' })
    await flushPromises()
    expect(rootFormData.field.pcpu).toEqual([{ pcpu_id: null, real_time_vcpu: 'n' }])
    await wrapper.find('select').setValue('2')
    expect(Number(rootFormData.field.pcpu[0].pcpu_id)).toBe(2)
    await wrapper.find('input[type="checkbox"]').setValue(true)
    expect(rootFormData.field.pcpu[0].real_time_vcpu).toBe('y')
  })

  it('adds and removes pCPUs but keeps the last one', async () => {
    const { wrapper, rootFormData } = mountField(CpuAffinity, {
      pcpu: [{ pcpu_id: 1, real_time_vcpu: 'n' }],
    })
    const tools = () => wrapper.findAll('.ToolSet > div')
    await tools()[1].trigger('click')
    expect(rootFormData.field.pcpu).toHaveLength(2)
    await tools()[0].trigger('click')
    expect(rootFormData.field.pcpu).toHaveLength(1)
    await tools()[0].trigger('click')
    expect(rootFormData.field.pcpu).toHaveLength(1)
  })

  it('toggles exclusive pCPU ownership for a standard VM', async () => {
    const { wrapper, rootFormData } = mountField(
      CpuAffinity,
      { pcpu: [{ pcpu_id: 1, real_time_vcpu: 'n' }] },
      { vmType: 'STANDARD_VM', formData: { own_pcpu: 'n' } },
    )
    await wrapper.find('input[type="checkbox"]').trigger('click')
    expect(rootFormData.own_pcpu).toBe('y')
  })

  it('adds a pCPU when the list was emptied', async () => {
    const { wrapper, rootFormData } = mountField(CpuAffinity, { pcpu: [] })
    rootFormData.field.pcpu.splice(0)
    await flushPromises()
    await wrapper.find('.ToolSet > div').trigger('click')
    expect(rootFormData.field.pcpu).toHaveLength(1)
  })
})
